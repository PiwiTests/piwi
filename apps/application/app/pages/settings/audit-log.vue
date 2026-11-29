<script setup lang="ts">
/**
 * Settings → Audit log: who signed in, who changed who may do what, and who changed a setting, a credential or a
 * connection, for administrators.
 */
</script>

<template>
  <div class="space-y-6" data-tour="audit-log-page">
    <SectionCard
      title="Audit log"
      icon="i-lucide-scroll-text"
      subtitle="Who signed in, and who changed access, settings, credentials and connections"
      help="settings.audit-log"
      data-testid="audit-log"
      data-shot="audit-log"
      data-tour="audit-log-events"
    >
      <AuditEventList />
    </SectionCard>
  </div>
</template>
