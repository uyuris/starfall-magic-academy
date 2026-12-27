// The 舞台 an errand or a study circle takes place on: the one closed list both offers choose from, and its gate.
//
// Every stage is a field location of the academy that has its own background art. An offer holds one of them as its
// location_id; the display name is the location definition's own (the academy map's).

import { academyMapPlaceOfLocation } from './routingDestinations.mjs';

export const ACADEMY_STAGES = Object.freeze([
  'courtyard_fountain',
  'front_gate_morning',
  'old_corridor',
  'library_reading_room',
  'forbidden_archive_door',
  'herbology_garden',
  'infirmary_soft_light',
  'alchemy_lab',
  'astronomy_tower_observatory',
  'rooftop_wind_bells',
  'dormitory_lounge',
  'student_cafeteria_magic_lamps',
  'training_ground_runes',
  'dueling_arena_empty',
  'chapel_of_stars',
  'music_room_enchanted_piano',
  'art_room_golem_models',
  'magic_tool_workshop',
  'map_room_suspended_globe',
  'clocktower_staircase',
  'underground_waterway',
  'crystal_cave_below_school',
  'student_council_room',
  'teacher_office_evening',
  'familiar_stables',
  'sealed_ritual_room'
].map((id) => Object.freeze({ location_id: id, display_name: academyMapPlaceOfLocation(id).display_name })));

const ACADEMY_STAGE_BY_ID = new Map(ACADEMY_STAGES.map((stage) => [stage.location_id, stage]));

export function isAcademyStageId(value) {
  return ACADEMY_STAGE_BY_ID.has(value);
}

export function requiredAcademyStageId(value, label) {
  if (!isAcademyStageId(value)) throw new Error(`${label} must be an academy stage: got ${JSON.stringify(value)}`);
  return value;
}

export function academyStageName(locationId) {
  return ACADEMY_STAGE_BY_ID.get(requiredAcademyStageId(locationId, 'location_id')).display_name;
}

// The offer prompt's and response schema's shape of the list: `- id: 名前` lines, and the location_id property.
export const ACADEMY_STAGE_PROMPT_LINES = Object.freeze(ACADEMY_STAGES.map((stage) => `- ${stage.location_id}: ${stage.display_name}`));
export const ACADEMY_STAGE_ID_SCHEMA = Object.freeze({ type: 'string', enum: ACADEMY_STAGES.map((stage) => stage.location_id) });
