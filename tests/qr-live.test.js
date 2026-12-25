import test from "node:test";
import assert from "node:assert/strict";
import { destination, upcomingLives } from "../qr-live.js";
import { allowedOrigin, validEvent, tokenMatches } from "../lib/qr-analytics.js";
test("validated link destinations", () => {
  assert.equal(destination("https://www.tiktok.com/@vision", "tiktok"),"https://www.tiktok.com/@vision");
  assert.equal(destination("https://www.whatnot.com/user/vision","whatnot"),"https://www.whatnot.com/user/vision");
  for (const url of [null,"javascript:alert(1)","https://tiktok.com.evil.test/x","https://tiktok.com@evil.test","http://tiktok.com/x"]) assert.equal(destination(url,"tiktok"),null);
  assert.equal(destination("/","shop"),"/");
});
test("only future dated lives with an explicit timezone, sorted", () => {
  const x = [{ title:"B",platform:"TikTok",startsAt:"2027-02-01T20:00:00+01:00" },{ title:"A",platform:"Whatnot",startsAt:"2027-01-01T20:00:00+01:00" },{ title:"Old",platform:"TikTok",startsAt:"2026-01-01T20:00:00+01:00" },{title:"Invalid",platform:"TikTok",startsAt:"2027-01-01T10:00:00"}];
  assert.deepEqual(upcomingLives(x,Date.parse("2026-12-25T00:00:00Z")).map(v=>v.title),["A","B"]);
});
test("analytics allowlist, origin and private stats authentication", () => {
  assert.equal(validEvent("view"),true); assert.equal(validEvent("view:123"),false);
  assert.equal(allowedOrigin("https://example.com","https://example.com"),true);
  assert.equal(allowedOrigin("https://evil.com","https://example.com"),false);
  const token="x".repeat(32);
  assert.equal(tokenMatches("Bearer "+token,token),true);
  assert.equal(tokenMatches("Bearer wrong",token),false);
  assert.equal(tokenMatches("Bearer x","x"),false);
});
