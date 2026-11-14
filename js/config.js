// =====================================================================
//  CONFIGURAÇÃO — edite este arquivo antes de publicar
// =====================================================================

// Nome que aparece no app
export const APP_NAME = 'Resenha';

// Supabase > Project Settings > API
//  - Project URL
//  - anon public key (ou "publishable key")
// Essa chave PODE ficar pública no GitHub: quem protege os dados são as
// regras de segurança (RLS) criadas pelo supabase/schema.sql.
export const SUPABASE_URL = 'https://esiokwvfimvzbzmfbrhu.supabase.co';
export const SUPABASE_ANON_KEY = 'sb_publishable_GWRKJ8tT74HGnx9stY-s-g_aGVGRlCR';

// Servidores que ajudam os computadores a se encontrarem na internet.
// STUN (gratuito) resolve a maioria das redes. Para redes corporativas,
// 4G/5G ou roteadores restritivos, adicione um servidor TURN (veja o README).
export const ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  // {
  //   urls: ['turn:SEU-SERVIDOR-TURN:3478', 'turns:SEU-SERVIDOR-TURN:443?transport=tcp'],
  //   username: 'usuario',
  //   credential: 'senha',
  // },
];
