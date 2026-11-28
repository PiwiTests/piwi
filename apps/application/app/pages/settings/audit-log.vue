<script setup lang="ts">
/** Settings → Audit log: who signed in and who changed who may do what, for administrators. */
</script>

<template>
  <div class="space-y-6" data-tour="audit-log-page">
    <SectionCard
      title="Audit log"
      icon="i-lucide-scroll-text"
      subtitle="Who signed in and who changed who may do what"
      help="settings.audit-log"
      data-testid="audit-log"
      data-shot="audit-log"
      data-tour="audit-log-events"
    >
      <AuditEventList />
    </SectionCard>
  </div>
</template>
