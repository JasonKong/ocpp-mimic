<script setup lang="ts">
import type { TariffForm } from '../tariff.js';

/**
 * The tariff form's fields: one price per part, an optional off-peak energy
 * price, one tax for every part, a minimum and a maximum. The session view's
 * reference tariff and the Demo page's site tariff use it.
 */
const form = defineModel<TariffForm>({ required: true });
</script>

<template>
  <div class="tariff-fields">
    <label>Currency <input v-model="form.currency" maxlength="3" class="short" /></label>
    <label>Session fee <input v-model="form.fixedFee" inputmode="decimal" /></label>
    <label>Per kWh <input v-model="form.priceKwh" inputmode="decimal" /></label>
    <label
      >Off-peak per kWh <input v-model="form.offPeakKwh" inputmode="decimal" /> from
      <input
        v-model="form.offPeakFrom"
        class="short"
        placeholder="21:00"
        aria-label="Off-peak from" />
      to
      <input v-model="form.offPeakTo" class="short" placeholder="07:00" aria-label="Off-peak to"
    /></label>
    <label>Per charging minute <input v-model="form.chargingMinute" inputmode="decimal" /></label>
    <label>Idle fee per minute <input v-model="form.idleMinute" inputmode="decimal" /></label>
    <label
      >Tax <input v-model="form.taxName" class="short" aria-label="Tax name" />
      <input v-model="form.taxPercent" inputmode="decimal" class="short" aria-label="Tax percent" />
      %</label
    >
    <label>Minimum <input v-model="form.minCost" inputmode="decimal" /></label>
    <label>Maximum <input v-model="form.maxCost" inputmode="decimal" /></label>
    <p class="hint">
      Prices before tax; an empty field leaves that part out. It is a 2.1 TariffType; the off-peak
      hours are the station's local time (UTC for 1.6) and become a time-of-day condition on the
      energy price.
    </p>
  </div>
</template>

<style scoped>
.tariff-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 8px;
}
.tariff-fields label {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
  color: var(--muted);
}
.tariff-fields .short {
  width: 5em;
}
.tariff-fields .hint {
  grid-column: 1 / -1;
  margin: 0;
  font-size: 12px;
  color: var(--muted);
}
</style>
