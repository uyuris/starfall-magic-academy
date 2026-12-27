// 本編 app/src が実際に送信する構造化要求（response_format.json_schema.name）の閉集合一覧。
// 定義のみで送信されない死蔵スキーマは含めない。
export const STRUCTURED_REQUEST_SCHEMA_NAMES = Object.freeze([
  'arena_match_voices',
  'auction_bid_turn',
  'auction_bow_out',
  'auction_equipment_naming',
  'auction_murmur',
  'character_emotion_choice',
  'concert_hall_direction',
  'concert_hall_materials',
  'concert_hall_section_notes',
  'concert_hall_skeleton',
  'craft_naming_record',
  'errand_offer_record',
  'homunculus_face_selection',
  'library_book_selection',
  'library_footnote_references',
  'library_style_and_category_selection',
  'library_style_selection',
  'lounge_event_flag_judgment_record',
  'study_circle_offer_record',
  'work_record_recall_choice'
]);
