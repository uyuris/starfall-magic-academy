// Weekly magic-material rotation: which of the six elements the Sanrin gathering
// points and the shop's two material slots offer in a given academy week.
//
// Pure and deterministic over elapsed_weeks: the same week always yields the same
// elements, a new week re-draws them. The gathering draw and the shop draw use
// independent seeds, so each picks distinct elements within itself (no element
// twice among the four gathering slots, none twice among the two shop slots) while
// the two draws are free to overlap with each other.
//
// elapsed_weeks that is not a non-negative integer is fail-fast wrong input.

import { createRng, deriveSeed } from './dungeon/dungeonRng.mjs';
import { MATERIAL_ELEMENTS, materialItemId } from './dungeonMaterialCatalog.mjs';

// Gathering slot index i (0..3) supplies material_<element>_t1.
export const WEEKLY_GATHERING_SLOT_COUNT = 4;
export const WEEKLY_GATHERING_MATERIAL_TIER = 1;
// Shop slot index i supplies the tier at WEEKLY_SHOP_SLOT_TIERS[i].
export const WEEKLY_SHOP_SLOT_TIERS = Object.freeze([1, 2]);

const GATHERING_SEED_BASE = 0x6a7e_5a11;
const SHOP_SEED_BASE = 0x5b09_ca7e;

function assertElapsedWeeks(elapsedWeeks) {
  if (!Number.isInteger(elapsedWeeks) || elapsedWeeks < 0) {
    throw new Error(`weekly material rotation requires elapsed_weeks to be a non-negative integer: ${elapsedWeeks}`);
  }
  return elapsedWeeks;
}

function drawDistinctElements(seedBase, elapsedWeeks, count) {
  const week = assertElapsedWeeks(elapsedWeeks);
  return createRng(deriveSeed(seedBase, week)).shuffle(MATERIAL_ELEMENTS).slice(0, count);
}

// The four T1 material ids for gathering slots 0..3 in this week.
export function weeklyGatheringMaterialIds(elapsedWeeks) {
  return drawDistinctElements(GATHERING_SEED_BASE, elapsedWeeks, WEEKLY_GATHERING_SLOT_COUNT)
    .map((element) => materialItemId(element, WEEKLY_GATHERING_MATERIAL_TIER));
}

// The material ids for shop slots 0..1 in this week: slot 0 is T1, slot 1 is T2,
// and the two slots never share an element.
export function weeklyShopMaterialIds(elapsedWeeks) {
  return drawDistinctElements(SHOP_SEED_BASE, elapsedWeeks, WEEKLY_SHOP_SLOT_TIERS.length)
    .map((element, slot) => materialItemId(element, WEEKLY_SHOP_SLOT_TIERS[slot]));
}
