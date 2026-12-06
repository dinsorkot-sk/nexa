import {
  Body, ConflictException, Controller, Get, Header, HttpCode, Inject, Post, UnauthorizedException,
} from '@nestjs/common';
import { SUPERUSER_ID } from '@nexa/engine';
import { z } from 'zod';
import { MAX_LOGIN_LENGTH } from './auth-requests';
import { AuthService } from './auth.service';
import { EngineService } from './engine.service';
import { PLAN_LIMITS } from './platform-tenants';
import { CallerParam, type Caller } from './request-env';

const signupRequest = z.object({
  tenant: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().max(MAX_LOGIN_LENGTH).pipe(z.email()).transform((v) => v.toLowerCase()),
  password: z.string().min(12).max(1024),
  plan: z.enum(['starter', 'pro', 'enterprise']).default('starter'),
});

@Controller('api/platform')
export class PlatformController {
  constructor(
    @Inject(EngineService) private readonly engine: EngineService,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  @Post('signup')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  async signup(@Body() body: unknown) {
    const input = signupRequest.parse(body);
    if (this.engine.hasTenant(input.tenant)) {
      throw new ConflictException('Workspace slug is already taken');
    }

    this.engine.platformTenants.reserve({
      slug: input.tenant,
      name: input.name,
      plan: input.plan,
      status: 'active',
    });

    try {
      const handle = await this.engine.tenant(input.tenant);
      const suEnv = handle.env({ uid: SUPERUSER_ID });

      const companies = await suEnv.model('res.company').search([]);
      let companyId = companies.ids[0];
      if (companyId !== undefined) {
        await suEnv.model('res.company').browse([companyId]).write({ name: input.name });
      } else {
        [companyId] = (await suEnv.model('res.company').create({ name: input.name })).ids;
      }

      const [groupId] = (await suEnv.model('res.groups').search([['code', '=', 'base.group_system']])).ids;
      const existingAdmins = await suEnv.model('res.users').search([['login', '=', 'admin']]);

      let adminUid: number;
      if (existingAdmins.ids.length > 0) {
        adminUid = existingAdmins.ids[0]!;
        await suEnv.model('res.users').browse([adminUid]).write({
          name: input.name,
          login: input.email,
          ...(groupId !== undefined ? { group_ids: [groupId] } : {}),
        });
      } else {
        const created = await suEnv.model('res.users').create({
          name: input.name,
          login: input.email,
          company_id: companyId,
          company_ids: companyId !== undefined ? [companyId] : [],
          group_ids: groupId !== undefined ? [groupId] : [],
        });
        adminUid = created.ids[0]!;
      }

      await this.auth.provisionPassword(input.tenant, input.email, input.password);
      await this.engine.platformTenants.commit();

      const issued = await this.auth.issueSession(input.tenant, adminUid, 'Signup session');
      return {
        tokenType: 'Bearer' as const,
        accessToken: issued.token,
        expiresAt: issued.expiresAt,
        tenant: input.tenant,
        plan: input.plan,
      };
    } catch (error) {
      await this.engine.platformTenants.remove(input.tenant);
      throw error;
    }
  }

  @Get('tenant')
  @Header('Cache-Control', 'no-store')
  async tenant(@CallerParam() caller: Caller) {
    const identity = await this.resolveCaller(caller);
    await this.engine.env(identity.tenant, identity.uid);
    const handle = await this.engine.tenant(identity.tenant);

    const record = this.engine.platformTenants.get(identity.tenant);
    const plan = record?.plan ?? 'enterprise';
    const status = record?.status ?? 'active';
    const name = record?.name ?? identity.tenant;

    const [userCountRow] = await handle.driver.query<{ count: number }>({
      text: 'SELECT count(*)::int AS count FROM res_users WHERE id > $1 AND active = true',
      params: [SUPERUSER_ID],
    });
    const [companyCountRow] = await handle.driver.query<{ count: number }>({
      text: 'SELECT count(*)::int AS count FROM res_company',
      params: [],
    });

    return {
      slug: identity.tenant,
      name,
      plan,
      status,
      limits: PLAN_LIMITS[plan],
      usage: {
        users: userCountRow?.count ?? 0,
        companies: companyCountRow?.count ?? 0,
      },
    };
  }

  private async resolveCaller(caller: Caller): Promise<{ tenant: string; uid: number }> {
    if (caller.bearerToken) {
      const authenticated = await this.auth.authenticate(caller.bearerToken);
      return { tenant: authenticated.tenant, uid: authenticated.uid };
    }
    if (!this.engine.config.devAuth || caller.tenant === undefined || caller.uid === undefined) {
      throw new UnauthorizedException('A valid bearer token is required');
    }
    return { tenant: caller.tenant, uid: caller.uid };
  }
}
