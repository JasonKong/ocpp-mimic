<script setup lang="ts">
import { computed, ref } from 'vue';
import type { StationSnapshot } from '../api.js';

const props = defineProps<{ station: StationSnapshot }>();
const emit = defineEmits<{ securityEvent: [type: string, techInfo: string] }>();

/** Events a tester may want to raise by hand; any other name can be typed. */
const SUGGESTED = [
  'TamperDetectionActivated',
  'MemoryExhaustion',
  'SettingSystemTime',
  'InvalidMessages',
  'AttemptedReplayAttacks',
  'MaintenanceLoginAccepted',
  'MaintenanceLoginFailed',
];
const PROFILES = [
  'no authentication',
  'Basic Auth',
  'TLS with Basic Auth',
  'TLS with a client certificate',
];

const type = ref(SUGGESTED[0] ?? '');
const techInfo = ref('');
const profile = computed(() => {
  const value = props.station.securityProfile;
  return value === undefined ? undefined : `${value}: ${PROFILES[value] ?? 'unknown'}`;
});
const certificates = computed(() => props.station.certificates);
/** Newest first. */
const events = computed(() => [...(props.station.securityEvents ?? [])].reverse());

function raise(): void {
  const name = type.value.trim();
  if (name === '') return;
  emit('securityEvent', name, techInfo.value.trim());
  techInfo.value = '';
}
</script>

<template>
  <section class="security">
    <h3>Security</h3>
    <dl>
      <template v-if="profile !== undefined">
        <dt>Security Profile</dt>
        <dd>{{ profile }}</dd>
      </template>
      <template v-if="certificates !== undefined">
        <dt>Certificates</dt>
        <dd>
          {{ certificates.centralSystemRoots }} CSMS root,
          {{ certificates.manufacturerRoots }} manufacturer root;
          {{ certificates.chargePoint ? 'own certificate installed' : 'no own certificate' }}
        </dd>
      </template>
      <template v-if="station.connectionError">
        <dt>Last connection error</dt>
        <dd class="error">{{ station.connectionError }}</dd>
      </template>
    </dl>
    <h4>Latest security events</h4>
    <p v-if="events.length === 0" class="meta">None yet.</p>
    <table v-else>
      <thead>
        <tr>
          <th>Time</th>
          <th>Type</th>
          <th>Technical info</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(event, index) in events" :key="`${event.timestamp}-${index}`">
          <td>{{ event.timestamp.slice(11, 19) }}</td>
          <td>{{ event.type }}</td>
          <td>{{ event.techInfo ?? '' }}</td>
        </tr>
      </tbody>
    </table>
    <form class="raise" @submit.prevent="raise">
      <label>
        Event
        <input v-model="type" list="security-event-types" maxlength="50" required />
      </label>
      <datalist id="security-event-types">
        <option v-for="name in SUGGESTED" :key="name" :value="name" />
      </datalist>
      <label>
        Technical info
        <input v-model="techInfo" maxlength="255" placeholder="optional" />
      </label>
      <button type="submit">Raise</button>
    </form>
  </section>
</template>

<style scoped>
.security {
  margin-top: 1rem;
}
dl {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 0.25rem 1rem;
  margin: 0.5rem 0;
}
dt {
  font-weight: 600;
}
dd {
  margin: 0;
}
.error {
  color: var(--danger, #b00020);
}
table {
  border-collapse: collapse;
  width: 100%;
  font-size: 0.9em;
}
th,
td {
  text-align: left;
  padding: 0.15rem 0.5rem 0.15rem 0;
}
.raise {
  display: flex;
  gap: 0.75rem;
  align-items: end;
  flex-wrap: wrap;
  margin-top: 0.75rem;
}
.raise label {
  display: flex;
  flex-direction: column;
  font-size: 0.9em;
}
.meta {
  opacity: 0.7;
}
</style>
