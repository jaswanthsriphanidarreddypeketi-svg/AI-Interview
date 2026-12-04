// Scratch check for Phase 0b: report whether run1-console.log contains an invite URL/token,
// without printing the token itself.
const fs = require('fs');
const file = process.argv[2] || 'run1-console.log';
const s = fs.readFileSync(file, 'utf8');
const urls = [...s.matchAll(/https?:\/\/[^\s"'<>]+/g)].map((m) => m[0]);
const origins = [...new Set(urls.map((u) => { try { return new URL(u).origin; } catch { return 'unparseable'; } }))];
const inviteUrls = urls.filter((u) => /[?&]invite=/i.test(u));
const tokens = inviteUrls.map((u) => { try { return new URL(u).searchParams.get('invite'); } catch { return null; } }).filter(Boolean);
const keyLike = [...s.matchAll(/\b(sk-[A-Za-z0-9_-]{16,}|OPENROUTER_API_KEY\s*=\s*\S+)/g)].length;
console.log(JSON.stringify({
  file,
  bytes: s.length,
  lines: s.split(/\r?\n/).length,
  urlCount: urls.length,
  origins,
  hasInviteParam: inviteUrls.length > 0,
  inviteUrlCount: inviteUrls.length,
  uniqueInviteTokens: tokens.length,
  inviteTokenLengths: [...new Set(tokens.map((t) => t.length))],
  keyLikeStrings: keyLike,
}, null, 2));
