// Supabase Edge Function "notify": phone notifications (with the number on the app icon) for Let's Roll.
// Keep "Enforce JWT verification" ON. Needs the SQL in supabase/push.sql run once.
// Actions (POST JSON):
//   {action:"key"}                          -> {publicKey}   (makes the push keys the first time)
//   {action:"subscribe", sub}               -> saves this phone for the signed-in member
//   {action:"send", kind:"msg"|"trip", id}  -> tells the right people about a message or a booking
import { createClient } from "jsr:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

async function keys() {
  const { data } = await admin.from("push_keys").select("public_key,private_key").eq("id", 1).maybeSingle();
  if (data) return data;
  const k = webpush.generateVAPIDKeys();
  await admin.from("push_keys").insert({ id: 1, public_key: k.publicKey, private_key: k.privateKey });
  return { public_key: k.publicKey, private_key: k.privateKey };
}
const drvOfEmail = async (email: string) => {
  const { data } = await admin.from("docs").select("path,data").eq("coll", "drivers");
  const hit = (data || []).find((r: any) => String(r.data?.email || "").toLowerCase() === email.toLowerCase());
  return hit ? String(hit.path).split("/")[1] : "buddy";
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const body = await req.json();
    if (body.action === "key") return json({ publicKey: (await keys()).public_key });

    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u } = await admin.auth.getUser(token);
    const email = String(u?.user?.email || "").toLowerCase();
    if (!email) return json({ error: "sign in first" }, 401);
    const { data: me } = await admin.from("members").select("email,role,name").ilike("email", email).maybeSingle();
    if (!me) return json({ error: "not a member" }, 403);

    if (body.action === "subscribe") {
      const sub = body.sub;
      if (!sub?.endpoint) return json({ error: "no subscription" }, 400);
      const driver = me.role === "buddy" ? await drvOfEmail(email) : null;
      await admin.from("push_subs").upsert({ endpoint: sub.endpoint, sub, email, role: me.role, driver, updated_at: new Date().toISOString() });
      return json({ ok: true });
    }

    if (body.action === "send") {
      const coll = body.kind === "msg" ? "msgs" : "trips";
      const { data: row } = await admin.from("docs").select("path,data").eq("path", `${coll}/${String(body.id || "")}`).maybeSingle();
      if (!row) return json({ error: "not found" }, 404);
      const d: any = row.data || {};
      const driver = String(d.driver || (String(body.id).includes("~") ? String(body.id).split("~")[0] : "buddy"));
      let to: { role?: string; driver?: string; email?: string }[] = [], title = "Let's Roll", text = "";
      if (coll === "msgs") {
        if (d.from === "boss") { to = [{ role: "buddy", driver }]; title = "💬 บอส"; text = d.textTh || d.text || ""; }
        else { to = [{ role: "owner" }]; title = "💬 " + (d.fromName || "Buddy"); text = d.textEn || d.text || ""; }
      } else {
        const when = `${d.date || ""} ${d.time || ""}`.trim();
        if (me.role === "buddy") {
          to = [{ role: "owner" }];
          if (d.bookedBy?.email) to.push({ email: String(d.bookedBy.email).toLowerCase() });
          title = d.status === "accepted" ? "✅ Buddy accepted" : d.status === "declined" ? "⚠️ Buddy can't make it" : "🚗 Trip update";
          text = when + (d.driverNoteEn || d.driverNote ? " — " + (d.driverNoteEn || d.driverNote) : "");
        } else {
          to = [{ role: "buddy", driver }];
          title = d.status === "cancelled" ? "❌ ยกเลิกงาน" : "🚗 งานใหม่";
          const stops = (d.stops || []).map((s: any) => s.labelTh || s.label || s.th || s.en).filter(Boolean).slice(0, 3).join(" → ");
          text = `${when} ${stops}`.trim();
        }
      }
      const { data: subs } = await admin.from("push_subs").select("endpoint,sub,email,role,driver");
      const targets = (subs || []).filter((s: any) => s.email !== email && to.some(t =>
        (t.email && s.email === t.email) || (t.role && s.role === t.role && (!t.driver || (s.driver || "buddy") === t.driver))));
      const { data: unread } = await admin.from("docs").select("data").eq("coll", "msgs");
      const k = await keys();
      webpush.setVapidDetails("mailto:admin@letsroll.app", k.public_key, k.private_key);
      let sent = 0;
      for (const s of targets) {
        const mine = (unread || []).filter((r: any) => !r.data?.readAt && (s.role === "buddy" ? r.data?.from === "boss" && (r.data?.driver || "buddy") === (s.driver || "buddy") : r.data?.from === "buddy")).length;
        try {
          await webpush.sendNotification(s.sub, JSON.stringify({ title, body: text.slice(0, 180), tag: coll + body.id, badge: Math.max(1, mine), url: "./" }));
          sent++;
        } catch (err: any) {
          if (err?.statusCode === 404 || err?.statusCode === 410) await admin.from("push_subs").delete().eq("endpoint", s.endpoint);
        }
      }
      return json({ ok: true, sent });
    }
    return json({ error: "unknown action" }, 400);
  } catch (err) {
    return json({ error: String((err as Error)?.message || err) }, 500);
  }
});
