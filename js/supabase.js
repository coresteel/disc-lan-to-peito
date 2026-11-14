import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

export const isConfigured =
  !SUPABASE_URL.includes('SEU-PROJETO') && !SUPABASE_ANON_KEY.startsWith('COLE-AQUI');

export const supabase = createClient(
  isConfigured ? SUPABASE_URL : 'https://exemplo.supabase.co',
  isConfigured ? SUPABASE_ANON_KEY : 'sem-chave',
  { realtime: { params: { eventsPerSecond: 50 } } },
);
