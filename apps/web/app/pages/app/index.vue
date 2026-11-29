<script setup lang="ts">
defineOptions({ name: 'EmployeeHomePage' })
definePageMeta({ layout: 'app', middleware: 'employee-auth' })

const { session } = useSession()
</script>

<template>
  <section class="space-y-4">
    <h1 class="text-xl font-semibold text-highlighted">
      สวัสดี {{ session?.me?.name || session?.login }}
    </h1>
    <p class="text-sm text-muted">
      เลือกงานที่ต้องการจากเมนูด้านซ้าย เมนูที่เห็นขึ้นอยู่กับบทบาทของคุณ
    </p>
  </section>
</template>
