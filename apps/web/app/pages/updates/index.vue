<script setup lang="ts">
definePageMeta({
  layout: 'default',
});

useSeoMeta({
  title: 'Updates & Changelog — Nexa ERP',
  description: 'บันทึกการอัปเดตและพัฒนาการของแพลตฟอร์ม Nexa ERP ตั้งแต่ Engine Core, Thai Starter Packs จนถึง AI Studio Copilot',
});

interface ChangelogEntry {
  id: string;
  category: 'web' | 'packs' | 'platform' | 'engine';
  version: string;
  title: string;
  description: string;
  date: string;
  badge: {
    label: string;
    color: 'primary' | 'secondary' | 'info' | 'warning' | 'neutral' | 'success';
    variant?: 'solid' | 'outline' | 'soft' | 'subtle';
  };
  highlights: string[];
  to?: string;
}

const selectedCategory = ref<'all' | ChangelogEntry['category']>('all');
const { t } = useI18n();

const categoryFilters = computed<{ key: 'all' | ChangelogEntry['category']; label: string }[]>(() => [
  { key: 'all', label: t('updates.catAll') },
  { key: 'platform', label: t('updates.catPlatform') },
  { key: 'packs', label: t('updates.catPacks') },
  { key: 'web', label: t('updates.catWeb') },
  { key: 'engine', label: t('updates.catEngine') },
]);

const entries: ChangelogEntry[] = [
  {
    id: 'v0.6.0',
    category: 'packs',
    version: 'v0.6.0',
    title: 'v0.6: Thai Sales, Purchasing & Inventory Depth, Least-Privilege Automation',
    description: 'ขยาย Thai Starter Packs ให้ครบวงจรขาย-ซื้อ-คลัง พร้อมสิทธิ์ยกระดับเฉพาะ automation (run_as) และการติดตั้งแพ็กแบบ batch',
    date: '2026-12-10',
    badge: {
      label: 'Latest · v0.6.0',
      color: 'primary',
      variant: 'subtle',
    },
    highlights: [
      'แพ็กใหม่/ขยาย: th_product, th_sales (ใบเสนอราคา → SO → ส่งของ → ใบแจ้งหนี้, pricelist, UoM, VAT), th_purchasing (RFQ → PO → รับของ → บิล พร้อม 3-way match), th_inventory (ต้นทุนถัวเฉลี่ย AVCO, lot/serial, ปรับยอด, รับคืน, reorder) และ th_crm (lead scoring, activities, สร้างใบเสนอราคาจาก opportunity)',
      'th_accounting เพิ่มบัญชี GR/IR, ส่วนต่างราคา และปรับสต็อก เพื่อเชื่อมคลังกับบัญชีแยกประเภท (ขายตัดสต็อก/COGS, รับของ/บิลซื้อ)',
      'Pack requires.packs (ตรวจแพ็กที่ต้องมีก่อน) และ freshFrom (ต้องสร้าง tenant ใหม่เมื่อเคยติดตั้งเวอร์ชันเก่ากว่าเกณฑ์ เพราะการติดตั้งซ้ำจะคงสิทธิ์เดิมไว้)',
      'E2 run_as: automation ยกระดับสิทธิ์ได้เฉพาะโมเดลใน elevated_models (automation_only, lockAfterCreate, audit automation_elevated) ตาม ADR 0006 ใช้กับ flow ขาย/ซื้อ/คลังของ th_*',
      'ติดตั้งแพ็กเร็วขึ้น: ขั้นตอน schema ที่ต่อเนื่อง (model, field, recName, expressions) รันเป็น MetadataStore.batch เดียว ได้ 1 revision ต่อ batch (ADR 0005) แพ็ก th_* ทั้งหมดได้ 8 revisions',
      'หมายเหตุการอัปเกรด: ยังไม่มี tenant จริง ให้สร้าง dev tenant ใหม่ที่ติดตั้งแพ็กเวอร์ชันเก่า และ tenant หลายบริษัทให้ติดตั้ง th_accounting ซ้ำในแต่ละบริษัท',
      'งานที่เลื่อนไป (open issues): #50-#53 (ราคา/ภาษีบรรทัดขาย, archive), #58, #59, #64, #67, #70 (ใบลดหนี้ผู้ขายสำหรับคืนสินค้า), #72, #73, #75',
    ],
    to: '/admin/company',
  },
  {
    id: 'v0.5.0',
    category: 'packs',
    version: 'v0.5.0',
    title: 'v0.5: Accounting Core, Thai Tax Reports & Bank Reconciliation',
    description: 'ยกระดับระบบบัญชีไทยแบบ Data-only ครบวงจร ทั้งผังบัญชี สมุดรายวัน วันปิดงวด ปีบัญชี งบการเงิน ภ.พ.30 / ภ.ง.ด.3/53 และนำเข้า statement ธนาคาร',
    date: '2026-12-07',
    badge: {
      label: 'v0.5.0',
      color: 'neutral',
      variant: 'subtle',
    },
    highlights: [
      'ผังบัญชี SME ไทย 14 บัญชี, สมุดรายวัน 5 เล่ม (SAL/PUR/BNK/CSH/MISC), เลขที่เอกสาร JE/BILL, วันปิดงวด (ir.date.lock) และปีบัญชี (x_fiscal_year)',
      'รายงานการเงินและภาษีไทย: งบทดลอง, งบกำไรขาดทุน, งบดุล, รายงานภาษีซื้อ-ขาย (ภ.พ.30) และรายงานภาษีหัก ณ ที่จ่าย (ภ.ง.ด.3 / ภ.ง.ด.53)',
      'นำเข้า Bank Statement (CSV) และจับคู่กระทบยอดในหน้า Reconciliation (/app/reconciliation)',
      'CI Gate ครบชุด: Engine Concept Guard, Lint/Typecheck/Test/Build และ Playwright E2E',
    ],
    to: '/app/reconciliation',
  },
  {
    id: 'v1.0.0-rc.4',
    category: 'web',
    version: 'v1.0.0-rc.4',
    title: 'User Manual (/docs), Layout Scrollbar & Navbar Polish',
    description: 'เพิ่มหน้าคู่มือการใช้งานฉบับสมบูรณ์ พร้อมแก้ไขปัญหา vertical scrollbar ซ้อนกันและปุ่ม sidebar toggle ซ้ำใน App Shell',
    date: '2026-12-06',
    badge: {
      label: 'v1.0.0-rc.4',
      color: 'neutral',
      variant: 'subtle',
    },
    highlights: [
      'เพิ่มหน้า Docs & User Manual (/docs) พร้อมระบบค้นหา กรองหมวดหมู่ สารบัญ sticky และปุ่มคัดลอกคำสั่ง CLI',
      'นำ <UDashboardPanel> ชั้นในที่ซ้อนกันออกจากหน้า Admin, Platform และ Studio ทั้ง 10 หน้า และป้องกัน outer html scrollbar ใน layout: app',
      'ลบ <UDashboardSidebarToggle> ที่ซ้ำใน #leading ของ navbar ออกเหลือปุ่มเดียว',
    ],
    to: '/docs',
  },
  {
    id: 'v1.0.0-rc.3',
    category: 'platform',
    version: 'v1.0.0-rc.3',
    title: 'P3: AI Studio Copilot, Pack Export & Tenant Control Plane',
    description: 'ยกระดับการสร้างแอปและบริหารจัดการหลายองค์กรด้วย AI Copilot, ระบบ Export แพ็กเกจ และหน้าควบคุม Tenant',
    date: '2026-12-06',
    badge: {
      label: 'P3 · Platform & AI',
      color: 'info',
      variant: 'subtle',
    },
    highlights: [
      'AI Studio Copilot (/studio/copilot): พิมพ์คำสั่งภาษาธรรมชาติเพื่อร่าง Custom Model, Fields, Views และ Menu อัตโนมัติ',
      'Pack Marketplace & Export (/studio/marketplace): ส่งออกโครงสร้าง Studio เป็น JSON Pack เพื่อนำไปติดตั้งใน Workspace อื่นได้',
      'Tenant Control Plane (/platform/tenants): ตรวจสอบการใช้งาน, ขีดจำกัดผู้ใช้/บริษัท และจัดการสถานะ Active / Suspended ของแต่ละ Tenant',
    ],
    to: '/studio/copilot',
  },
  {
    id: 'v1.0.0-rc.2',
    category: 'packs',
    version: 'v1.0.0-rc.2',
    title: 'P2: Official Thai Starter Packs (5 Core Modules)',
    description: 'ชุดแพ็กเกจมาตรฐานสำหรับธุรกิจ SME ไทยแบบ Data-only ติดตั้งซ้ำได้โดยไม่ทับข้อมูลที่ปรับแต่งไว้',
    date: '2026-12-06',
    badge: {
      label: 'P2 · Thai Packs',
      color: 'success',
      variant: 'subtle',
    },
    highlights: [
      'เปิดตัว 5 Official Packs: th_accounting, th_sales, th_crm, th_purchasing และ th_inventory',
      'รองรับภาษีมูลค่าเพิ่ม 7% (VAT), ใบกำกับภาษีเต็มรูป (เลขผู้เสียภาษี 13 หลัก + สาขา), ใบลดหนี้/ใบเพิ่มหนี้ (CN/DN) และภาษีหัก ณ ที่จ่าย (WHT)',
      'ติดตั้งได้ทันทีจากหน้า Company Setup & Starter Packs (/admin/company) หรือ Marketplace',
    ],
    to: '/admin/company',
  },
  {
    id: 'v1.0.0-rc.1',
    category: 'web',
    version: 'v1.0.0-rc.1',
    title: 'P1: Multi-View Workspace, Command Palette & Chatter Plus',
    description: 'เพิ่มมุมมองวิเคราะห์ข้อมูลครบชุด พร้อมตัวช่วยค้นหาด่วนและระบบติดตามงานในเอกสาร',
    date: '2026-12-06',
    badge: {
      label: 'P1 · Workspace UX',
      color: 'secondary',
      variant: 'subtle',
    },
    highlights: [
      'รองรับ 5 มุมมองใน /app/[actionXmlId]: List, Kanban, Pivot, Graph และ Form พร้อมเชื่อมต่อ read_group API',
      'เพิ่ม Command Palette (Ctrl+K / Cmd+K) สำหรับค้นหาเมนู, Studio และสลับบริษัทอย่างรวดเร็ว',
      'เพิ่ม Chatter Activities (mail.activity / To-do) และการอัปโหลด/พรีวิวไฟล์แนบในหน้าเอกสาร รวมถึงชุด Playwright E2E smoke tests',
    ],
    to: '/app',
  },
  {
    id: 'v0.9.0',
    category: 'web',
    version: 'v0.9.0',
    title: 'W1–W7: Nuxt 4 Web App Shell, Studio Builder & Portal',
    description: 'วางโครงสร้างเว็บแอปพลิเคชันด้วย Nuxt 4 + Nuxt UI v4 พร้อมธีม Cobalt, หน้าแอดมิน และ Portal ภายนอก',
    date: '2026-12-06',
    badge: {
      label: 'Web Foundation',
      color: 'neutral',
      variant: 'outline',
    },
    highlights: [
      'สร้างหน้า SaaS Onboarding (/ , /pricing, /signup, /login, /mfa/enroll) และระบบจัดการสิทธิ์ (/admin/users, /admin/roles, /admin/billing)',
      'สร้าง No-Code Studio Builder (/studio/models, /studio/views) สำหรับออกแบบ Model, Field, View, Button และ Menu',
      'เพิ่มหน้า Payment Reconciliation (/app/reconciliation) และ Token-Scoped External Portal (/portal)',
    ],
    to: '/studio/models',
  },
  {
    id: 'v0.8.0',
    category: 'engine',
    version: 'v0.8.0',
    title: 'Engine Core, Accounting Invariants & Sales-to-Ledger Proof',
    description: 'ปิดช่องว่างสำคัญของ Metadata Engine และพิสูจน์ความถูกต้องทางบัญชีบน PGlite และ PostgreSQL 17',
    date: '2026-12-05',
    badge: {
      label: 'Engine & API',
      color: 'warning',
      variant: 'subtle',
    },
    highlights: [
      'ปิด GAP-ACT-1: รองรับ mail_template และ report server actions ผ่าน ir.button record',
      'รองรับการทำสำเนา record (copy()) ร่วมกับ writeGroups และแก้ไข date serialization ให้สอดคล้องทั้ง PGlite และ PostgreSQL',
      'ผ่านชุดทดสอบ Sales → Invoice → Ledger → Payment → Reconciliation บนฐานข้อมูลจริง',
    ],
  },
];

const filteredEntries = computed(() => {
  if (selectedCategory.value === 'all') return entries;
  return entries.filter((entry) => entry.category === selectedCategory.value);
});
</script>

<template>
  <UContainer class="py-10 sm:py-16">
    <div class="flex flex-col gap-12">
      <!-- Header aligned with changelog column -->
      <div class="mx-auto w-full max-w-2xl flex flex-col gap-4 border-b border-default pb-8">
        <div class="flex flex-wrap items-center gap-2">
          <UBadge label="UPDATES" color="primary" variant="subtle" size="sm" class="font-mono" />
          <UBadge label="v1.0.0-rc.4" color="neutral" variant="outline" size="sm" class="font-mono" />
        </div>

        <div class="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <div class="space-y-2">
            <h1 class="text-3xl sm:text-4xl font-bold tracking-tight">
              {{ t('updates.title') }}
            </h1>
            <p class="text-base text-muted">
              {{ t('updates.subtitle') }}
            </p>
          </div>

          <UButton
            :label="t('updates.readManual')"
            to="/docs"
            icon="i-lucide-book-open"
            color="neutral"
            variant="outline"
            size="sm"
            class="shrink-0 self-start sm:self-end"
          />
        </div>

        <!-- Category Filters -->
        <div class="flex flex-wrap items-center gap-1.5 pt-2">
          <UButton
            v-for="filter in categoryFilters"
            :key="filter.key"
            :label="filter.label"
            size="sm"
            :color="selectedCategory === filter.key ? 'primary' : 'neutral'"
            :variant="selectedCategory === filter.key ? 'solid' : 'ghost'"
            @click="selectedCategory = filter.key"
          />
        </div>
      </div>

      <!-- Changelog Timeline -->
      <UChangelogVersions>
        <UChangelogVersion
          v-for="entry in filteredEntries"
          :key="entry.id"
          :title="entry.title"
          :description="entry.description"
          :date="entry.date"
          :badge="entry.badge"
          :to="entry.to"
        >
          <template #body>
            <ul class="mt-4 space-y-2 text-sm text-muted list-disc ps-5">
              <li v-for="item in entry.highlights" :key="item" class="leading-relaxed">
                {{ item }}
              </li>
            </ul>
          </template>
        </UChangelogVersion>
      </UChangelogVersions>
    </div>
  </UContainer>
</template>
