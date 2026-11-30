<script setup lang="ts">
defineOptions({ name: 'NexaProductLandingPage' })
definePageMeta({ layout: false })

useSeoMeta({
  title: 'Nexa | ERP ที่ปรับเข้ากับงานของธุรกิจ',
  description: 'แพลตฟอร์ม ERP ที่ปรับโมเดลข้อมูลและกระบวนการทำงานให้เหมาะกับธุรกิจของคุณ',
})

useHead({ htmlAttrs: { lang: 'th' } })

const navigation = [
  { label: 'ความสามารถ', to: '#capabilities' },
  { label: 'Nexa Studio', to: '#studio' },
  { label: 'การทำงาน', to: '#workflow' },
]

const heroLinks = [
  { label: 'เข้าสู่ระบบ', to: '/login', icon: 'i-lucide-arrow-right' },
  { label: 'สำรวจ Nexa Studio', to: '/studio', color: 'neutral' as const, variant: 'outline' as const, icon: 'i-lucide-panels-top-left' },
]

const studioFeatures = [
  {
    title: 'กำหนดโมเดลของคุณ',
    description: 'สร้างโมเดลและฟิลด์ให้สอดคล้องกับข้อมูลที่ทีมต้องใช้',
    icon: 'i-lucide-box',
  },
  {
    title: 'ปรับหน้าจอให้เหมาะกับงาน',
    description: 'จัดการมุมมองหลักของแต่ละโมเดลได้จาก Studio',
    icon: 'i-lucide-panels-top-left',
  },
]

const capabilities = [
  {
    title: 'ข้อมูลมีโครงสร้างเดียวกัน',
    description: 'ใช้โมเดลและ metadata เป็นแกนกลาง เชื่อมข้อมูลกับหน้าจอและกระบวนการของ ERP',
    icon: 'i-lucide-network',
  },
  {
    title: 'ขายถึงใบแจ้งหนี้',
    description: 'เชื่อมใบสั่งขาย ใบแจ้งหนี้ และสถานะลูกหนี้ไว้ในโครงสร้างเดียวกัน',
    icon: 'i-lucide-file-text',
  },
  {
    title: 'พร้อมสำหรับภาษีไทย',
    description: 'รองรับข้อมูลภาษี 13 หลัก เลขที่เอกสารต่อเนื่อง และการหัก ณ ที่จ่าย',
    icon: 'i-lucide-receipt-text',
  },
  {
    title: 'ต่อยอดได้ด้วย Studio',
    description: 'เพิ่มโมเดลและฟิลด์สำหรับข้อมูลเฉพาะของธุรกิจ โดยไม่ต้องเริ่มจากระบบใหม่',
    icon: 'i-lucide-sliders-horizontal',
  },
]

const workflowSteps = [
  { number: '01', title: 'กำหนดโมเดล', description: 'สร้างโมเดลข้อมูลและฟิลด์ให้ตรงกับงานของทีม' },
  { number: '02', title: 'ขายและออกใบแจ้งหนี้', description: 'เชื่อมใบสั่งขายสู่ใบแจ้งหนี้และเลขที่ต่อเนื่อง' },
  { number: '03', title: 'ลงบัญชีและรับชำระ', description: 'บันทึกบัญชี กระทบยอด และติดตามสถานะชำระ' },
  { number: '04', title: 'ปรับเมื่อธุรกิจเปลี่ยน', description: 'กลับไปแก้โมเดลและมุมมองใน Studio ได้' },
]
</script>

<template>
  <div class="min-h-screen bg-default text-default">
      <UHeader>
        <template #left>
          <NuxtLink to="/" class="inline-flex items-center gap-2.5 rounded-md" aria-label="Nexa home">
            <span class="flex size-9 items-center justify-center rounded-xl bg-primary-600 text-white shadow-sm shadow-primary-600/20">
              <UIcon name="i-lucide-layers-3" class="size-5" />
            </span>
            <span class="text-lg font-semibold tracking-tight">Nexa</span>
          </NuxtLink>
        </template>

        <UNavigationMenu :items="navigation" />

        <template #right>
          <UButton label="เข้าสู่ระบบ" to="/login" color="neutral" variant="ghost" class="hidden sm:inline-flex" />
          <UButton label="เข้าสู่ Studio" to="/studio" trailing-icon="i-lucide-arrow-up-right" />
        </template>

        <template #body>
          <UNavigationMenu :items="navigation" orientation="vertical" class="-mx-2.5" />
          <USeparator class="my-4" />
          <div class="grid gap-2">
            <UButton label="เข้าสู่ระบบ" to="/login" color="neutral" variant="outline" block />
            <UButton label="เข้าสู่ Studio" to="/studio" trailing-icon="i-lucide-arrow-up-right" block />
          </div>
        </template>
      </UHeader>

      <main>
        <UPageHero
          title="ERP ที่ปรับเข้ากับงานจริงของธุรกิจ"
          description="จัดการข้อมูลและกระบวนการในระบบเดียว พร้อมปรับโครงสร้างให้เข้ากับวิธีทำงานของทีม"
          :links="heroLinks"
        >
          <template #top>
            <div class="pointer-events-none absolute inset-x-0 top-0 -z-10 mx-auto h-[32rem] max-w-6xl bg-[radial-gradient(ellipse_at_top,rgba(59,130,246,0.12),transparent_65%)]" />
          </template>

          <template #title>
            ERP ที่ปรับเข้ากับ
            <span class="text-primary">งานจริงของธุรกิจ</span>
          </template>

          <div class="mx-auto mt-10 w-full max-w-5xl px-4 sm:px-6">
            <div class="overflow-hidden rounded-2xl border border-default bg-default text-left shadow-2xl shadow-neutral-900/10 ring-1 ring-neutral-950/5">
              <div class="flex items-center justify-between border-b border-muted px-4 py-3 sm:px-6">
                <div class="flex items-center gap-3">
                  <span class="flex size-8 items-center justify-center rounded-lg bg-primary/10 text-primary-700 dark:text-primary-300">
                    <UIcon name="i-lucide-layout-dashboard" class="size-4" />
                  </span>
                  <div>
                    <p class="text-sm font-semibold text-highlighted">พื้นที่ทำงาน Nexa</p>
                    <p class="text-xs text-muted">ภาพตัวอย่างหน้าจอ</p>
                  </div>
                </div>
                <UBadge color="success" variant="subtle" size="sm">
                  <UIcon name="i-lucide-circle-check" class="mr-1 size-3" />
                  พร้อมทำงาน
                </UBadge>
              </div>

              <div class="grid min-h-64 sm:grid-cols-[12rem_1fr]">
                <aside class="hidden border-r border-muted bg-elevated/70 p-4 sm:block">
                  <p class="mb-3 px-2 text-[11px] font-semibold uppercase tracking-wider text-dimmed">เมนู</p>
                  <div class="space-y-1">
                    <div class="flex items-center gap-2 rounded-lg bg-primary/10 px-2.5 py-2 text-sm font-medium text-primary-700 dark:text-primary-300">
                      <UIcon name="i-lucide-shopping-bag" class="size-4" />
                      งานขาย
                    </div>
                    <div class="flex items-center gap-2 rounded-lg px-2.5 py-2 text-sm text-toned">
                      <UIcon name="i-lucide-contact-round" class="size-4" />
                      ผู้ติดต่อ
                    </div>
                    <div class="flex items-center gap-2 rounded-lg px-2.5 py-2 text-sm text-toned">
                      <UIcon name="i-lucide-panels-top-left" class="size-4" />
                      Nexa Studio
                    </div>
                  </div>
                </aside>

                <div class="p-4 sm:p-6">
                  <div class="flex flex-wrap items-end justify-between gap-3">
                    <div>
                      <p class="text-xs text-muted">พื้นที่ตัวอย่าง</p>
                      <h2 class="mt-1 text-lg font-semibold text-highlighted">เอกสารและข้อมูลของทีม</h2>
                    </div>
                    <UButton label="สร้างรายการ" icon="i-lucide-plus" size="sm" />
                  </div>

                  <div class="mt-5 overflow-hidden rounded-xl border border-default">
                    <div class="grid grid-cols-[1.2fr_1fr_auto] gap-3 bg-elevated px-3 py-2.5 text-xs font-medium text-muted sm:px-4">
                      <span>รายการ</span>
                      <span>ผู้ติดต่อ</span>
                      <span>สถานะ</span>
                    </div>
                    <div class="divide-y divide-muted text-sm">
                      <div class="grid grid-cols-[1.2fr_1fr_auto] items-center gap-3 px-3 py-3 sm:px-4">
                        <span class="font-medium text-highlighted">ใบสั่งขาย</span>
                        <span class="truncate text-muted">ข้อมูลลูกค้า</span>
                        <UBadge color="warning" variant="subtle" size="sm">รอดำเนินการ</UBadge>
                      </div>
                      <div class="grid grid-cols-[1.2fr_1fr_auto] items-center gap-3 px-3 py-3 sm:px-4">
                        <span class="font-medium text-highlighted">ผู้ติดต่อ</span>
                        <span class="truncate text-muted">ข้อมูลบริษัท</span>
                        <UBadge color="success" variant="subtle" size="sm">ยืนยันแล้ว</UBadge>
                      </div>
                      <div class="grid grid-cols-[1.2fr_1fr_auto] items-center gap-3 px-3 py-3 sm:px-4">
                        <span class="font-medium text-highlighted">โมเดลธุรกิจ</span>
                        <span class="truncate text-muted">Nexa Studio</span>
                        <UBadge color="primary" variant="subtle" size="sm">ปรับแต่งได้</UBadge>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </UPageHero>

        <UPageSection
          id="capabilities"
          headline="แพลตฟอร์มเดียว ยืดหยุ่นตามงาน"
          title="ระบบที่เติบโตไปพร้อมวิธีทำงานของคุณ"
          description="Nexa ใช้โมเดลข้อมูลเป็นแกนกลาง จึงเริ่มจากความสามารถที่ต้องใช้และค่อยปรับรายละเอียดให้เหมาะกับทีมได้"
        >
          <UPageGrid>
            <UPageCard
              v-for="feature in capabilities"
              :key="feature.title"
              v-bind="feature"
              variant="subtle"
              spotlight
            />
          </UPageGrid>
        </UPageSection>

        <UPageSection
          id="studio"
          headline="Nexa Studio"
          title="ปรับระบบได้ โดยไม่ต้องเริ่มใหม่"
          description="เมื่อกระบวนการของธุรกิจเปลี่ยน คุณสามารถต่อยอดโมเดลและมุมมองของระบบจาก Studio"
          orientation="horizontal"
          :features="studioFeatures"
        >
          <div class="rounded-2xl border border-default bg-elevated p-4 sm:p-6">
            <div class="rounded-xl border border-default bg-default p-4 shadow-sm">
              <div class="flex items-center justify-between gap-3 border-b border-muted pb-3">
                <div class="flex items-center gap-2">
                  <span class="flex size-8 items-center justify-center rounded-lg bg-primary/10 text-primary-700 dark:text-primary-300">
                    <UIcon name="i-lucide-panels-top-left" class="size-4" />
                  </span>
                  <div>
                    <p class="text-sm font-semibold text-highlighted">Model designer</p>
                    <p class="text-xs text-muted">ตัวอย่างการกำหนดข้อมูล</p>
                  </div>
                </div>
                <UIcon name="i-lucide-ellipsis" class="size-5 text-dimmed" />
              </div>
              <div class="space-y-2.5 pt-4">
                <div class="flex items-center justify-between rounded-lg bg-elevated px-3 py-2.5">
                  <span class="flex items-center gap-2 text-sm text-toned"><UIcon name="i-lucide-text-cursor-input" class="size-4 text-primary-700 dark:text-primary-300" />ชื่อรายการ</span>
                  <UBadge color="neutral" variant="outline" size="sm">ข้อความ</UBadge>
                </div>
                <div class="flex items-center justify-between rounded-lg bg-elevated px-3 py-2.5">
                  <span class="flex items-center gap-2 text-sm text-toned"><UIcon name="i-lucide-calendar-days" class="size-4 text-primary-700 dark:text-primary-300" />วันที่เอกสาร</span>
                  <UBadge color="neutral" variant="outline" size="sm">วันที่</UBadge>
                </div>
                <div class="flex items-center justify-between rounded-lg border border-dashed border-primary/40 px-3 py-2.5 text-sm text-primary-700 dark:text-primary-300">
                  <span class="flex items-center gap-2"><UIcon name="i-lucide-plus" class="size-4" />เพิ่มฟิลด์</span>
                  <UIcon name="i-lucide-grip" class="size-4 text-dimmed" />
                </div>
              </div>
            </div>
          </div>
        </UPageSection>

        <UPageSection
          id="workflow"
          headline="เริ่มต้นได้อย่างเป็นขั้นตอน"
          title="จากข้อมูล สู่กระบวนการที่ใช้งานได้"
          description="วางโครงสร้างตามสิ่งที่ทีมทำจริง แล้วปรับต่อได้ตามการใช้งาน"
        >
          <UPageGrid>
            <UPageCard
              v-for="step in workflowSteps"
              :key="step.number"
              :title="step.title"
              :description="step.description"
              :headline="step.number"
              variant="outline"
            />
          </UPageGrid>
        </UPageSection>

        <UPageCTA
          title="เริ่มต้นจากระบบที่ปรับได้"
          description="เข้าสู่ Nexa เพื่อจัดการระบบของคุณ หรือสำรวจเครื่องมือปรับแต่งใน Studio"
          :links="heroLinks"
          variant="naked"
          class="mx-auto max-w-6xl overflow-hidden rounded-3xl bg-primary/10 px-6 py-10 sm:px-10"
        />
      </main>

      <footer class="mx-auto flex max-w-7xl flex-col gap-3 px-6 py-8 text-sm text-muted sm:flex-row sm:items-center sm:justify-between lg:px-8">
        <NuxtLink to="/" class="font-semibold text-toned">Nexa</NuxtLink>
        <p>ERP ที่ปรับให้เข้ากับงานของธุรกิจ</p>
        <NuxtLink to="/login" class="font-medium text-primary-700 hover:text-primary-800 dark:text-primary-300 dark:hover:text-primary-200">เข้าสู่ระบบ</NuxtLink>
      </footer>
  </div>
</template>
