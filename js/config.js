// Settings you fill in once (Step 6). Both values are PUBLIC by design: they are safe in the browser,
// because the database only lets this key call start_attempt / finish_attempt (see supabase/schema.sql).
//
// Supabase dashboard > Project Settings > API Keys:
//   SUPABASE_URL  = the Project URL, e.g. 'https://abcdefghijklmnop.supabase.co'
//   SUPABASE_KEY  = the Publishable key ('sb_publishable_...'); a legacy 'anon' key also works
//
// Leave them empty to run in LOCAL TEST MODE: everything works, but nothing is saved.

export const SUPABASE_URL = 'https://kokqsjusovjijtpinbcb.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_W4cmJ9R6oHECXIh5Sy3big_XoR3PUpr';

export const SCORED_ROUNDS = 2;          // scored games per attempt (after one free practice round)
