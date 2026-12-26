// Privileged (host-capable) handlers for the margin module (v108).
//
// FINRA's margin statistics ship as an .xlsx workbook — a zip archive
// whose entries are DEFLATE-compressed XML. Decompressing it needs
// node:zlib, which action code may not import, so the download +
// unzip + sheet parse live here behind a typed contract; actions.ts
// calls ctx.executePrivileged and receives plain rows. The workbook
// is a 21 KB single-sheet file (shared strings + one worksheet), so a
// minimal read-only zip reader suffices — no dependency.

import { inflateRawSync } from "node:zlib";
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";

export const privileged = definePrivilegedContracts({
  // 交易工作台阈值提醒 · 邮箱通道 (2026-12-23): real SMTP delivery with
  // the owner's own mailbox credentials (QQ/163 授权码 etc.). Raw TCP /
  // TLS sockets are host capabilities, so the protocol lives here; the
  // password arrives per call from the server_secrets table and is
  // never logged or returned.
  sendSmtpEmail: {
    request: z.object({
      host: z.string().min(1).max(255),
      port: z.number().int().min(1).max(65535),
      secure: z.boolean(), // true = implicit TLS (465); false = plain + STARTTLS when offered (587/25)
      user: z.string().min(1).max(255),
      password: z.string().min(1).max(512),
      from: z.string().min(3).max(255),
      to: z.string().min(3).max(255),
      subject: z.string().min(1).max(200),
      text: z.string().min(1).max(8000),
    }),
    response: z.object({
      ok: z.boolean(),
      detail: z.string(),
    }),
    timeoutMs: 45000,
  },
  fetchFinraMargin: {
    request: z.object({}),
    response: z.object({
      rows: z.array(
        z.object({
          month: z.string(), // "2026-10"
          debt: z.number(), // debit balances, $ millions
          cash: z.number().nullable(), // free credit balances, cash accounts
          marginCredit: z.number().nullable(), // free credit balances, margin accounts
        }),
      ),
    }),
    timeoutMs: 60000,
  },
});

type FinraRow = z.infer<typeof privileged.fetchFinraMargin.response>["rows"][number];

function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&");
}

function unzipEntryText(buf: Uint8Array, name: string): string | null {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65536); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || dv.getUint32(off, true) !== 0x02014b50) break;
    const method = dv.getUint16(off + 10, true);
    const csize = dv.getUint32(off + 20, true);
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commentLen = dv.getUint16(off + 32, true);
    const localOff = dv.getUint32(off + 42, true);
    const fname = dec.decode(buf.subarray(off + 46, off + 46 + nameLen));
    if (fname === name) {
      if (csize === 0xffffffff) return null; // zip64 — not this file
      const dataStart = localOff + 30 + dv.getUint16(localOff + 26, true) + dv.getUint16(localOff + 28, true);
      const comp = buf.subarray(dataStart, dataStart + csize);
      const raw = method === 8 ? inflateRawSync(comp) : comp;
      return dec.decode(raw);
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

function parseFinraXlsx(buf: Uint8Array): FinraRow[] {
  // FINRA re-exported the workbook (verified 2026-12-23): strings are now
  // inline (t="inlineStr" with <is><t>…</t></is>) and there is no
  // xl/sharedStrings.xml at all — the old parser threw 结构变化 on every
  // refresh, leaving only the 13-month page seed. Support both layouts.
  const ssXml = unzipEntryText(buf, "xl/sharedStrings.xml");
  const sheetXml = unzipEntryText(buf, "xl/worksheets/sheet1.xml");
  if (!sheetXml) throw new Error("FINRA xlsx 结构变化（缺 sheet1）");
  const strings: string[] = [];
  if (ssXml) {
    for (const m of ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      const t = [...(m[1] ?? "").matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => x[1] ?? "").join("");
      strings.push(xmlUnescape(t));
    }
  }
  const rows: FinraRow[] = [];
  for (const rm of sheetXml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells = new Map<string, string>();
    for (const cm of (rm[1] ?? "").matchAll(/<c\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1] ?? "";
      const inner = cm[2] ?? "";
      const col = /r="([A-Z]+)\d+"/.exec(attrs)?.[1] ?? "";
      if (!col) continue;
      if (/t="inlineStr"/.test(attrs)) {
        const t = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => x[1] ?? "").join("");
        cells.set(col, xmlUnescape(t));
        continue;
      }
      const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
      if (v === undefined) continue;
      cells.set(col, /t="s"/.test(attrs) ? (strings[Number(v)] ?? "") : v);
    }
    const month = cells.get("A") ?? "";
    if (!/^\d{4}-\d{2}$/.test(month)) continue;
    const debt = Number(cells.get("B"));
    if (!Number.isFinite(debt) || debt <= 0) continue;
    const cash = Number(cells.get("C"));
    const mc = Number(cells.get("D"));
    rows.push({
      month,
      debt,
      cash: Number.isFinite(cash) && cash > 0 ? cash : null,
      marginCredit: Number.isFinite(mc) && mc > 0 ? mc : null,
    });
  }
  rows.sort((a, b) => (a.month < b.month ? -1 : 1));
  if (rows.length < 24) throw new Error(`FINRA xlsx 行数异常（${rows.length}）`);
  return rows;
}

// ---------------------------------------------------------------------------
// SMTP sender (alert email channel)
// ---------------------------------------------------------------------------

type SmtpRequest = z.infer<typeof privileged.sendSmtpEmail.request>;

/** Reject loopback / private / link-local literals so a saved config
 *  can never turn the sender into an internal-network probe. Hostnames
 *  are the owner's own mail server (smtp.qq.com etc.) and pass. */
function smtpHostBlocked(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a = 0, b = 0] = v4.slice(1).map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (h.includes(":")) return true; // IPv6 literals not accepted for SMTP config
  return false;
}

class SmtpSession {
  private buf = "";
  private waiters: { resolve: (line: string) => void; reject: (e: Error) => void }[] = [];
  private lines: string[] = [];
  private failure: Error | null = null;

  constructor(private socket: Socket) {
    this.attach(socket);
  }

  attach(socket: Socket): void {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buf += chunk;
      let idx: number;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).replace(/\r$/, "");
        this.buf = this.buf.slice(idx + 1);
        const waiter = this.waiters.shift();
        if (waiter) waiter.resolve(line);
        else this.lines.push(line);
      }
    });
    socket.on("error", (e: Error) => this.fail(e));
    socket.on("close", () => this.fail(new Error("SMTP 连接被服务器关闭")));
  }

  private fail(e: Error): void {
    if (!this.failure) this.failure = e;
    for (const w of this.waiters.splice(0)) w.reject(this.failure);
  }

  private nextLine(): Promise<string> {
    const queued = this.lines.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  /** Read one (possibly multiline) SMTP reply; returns code + text. */
  async reply(): Promise<{ code: number; text: string }> {
    const texts: string[] = [];
    for (;;) {
      const line = await this.nextLine();
      const m = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!m) throw new Error(`SMTP 响应无法解析：${line.slice(0, 120)}`);
      texts.push(m[3] ?? "");
      if (m[2] === " ") return { code: Number(m[1]), text: texts.join(" ") };
    }
  }

  async command(cmd: string, expect: number[], label: string): Promise<{ code: number; text: string }> {
    this.socket.write(`${cmd}\r\n`);
    const r = await this.reply();
    if (!expect.includes(r.code)) {
      throw new Error(`${label} 被服务器拒绝（${r.code} ${r.text.slice(0, 160)}）`);
    }
    return r;
  }

  writeRaw(data: string): void {
    this.socket.write(data);
  }

  destroy(): void {
    this.socket.destroy();
  }
}

function b64Utf8(s: string): string {
  return Buffer.from(s, "utf8").toString("base64");
}

async function sendSmtpEmailImpl(req: SmtpRequest): Promise<{ ok: boolean; detail: string }> {
  if (smtpHostBlocked(req.host)) {
    return { ok: false, detail: `SMTP 服务器地址 ${req.host} 指向内网/本机，已拒绝` };
  }
  let socket: Socket;
  try {
    socket = await new Promise<Socket>((resolve, reject) => {
      const s = req.secure
        ? tlsConnect({ host: req.host, port: req.port, servername: req.host, timeout: 15000 })
        : netConnect({ host: req.host, port: req.port, timeout: 15000 });
      const onError = (e: Error) => reject(e);
      s.once("error", onError);
      s.once(req.secure ? "secureConnect" : "connect", () => {
        s.removeListener("error", onError);
        resolve(s as Socket);
      });
      s.once("timeout", () => {
        s.destroy();
        reject(new Error(`连接 ${req.host}:${req.port} 超时`));
      });
    });
  } catch (e) {
    return {
      ok: false,
      detail: `无法连接 SMTP 服务器 ${req.host}:${req.port}：${e instanceof Error ? e.message : String(e)}（SMTP 直连默认被平台出口拦截，需在 Muse 设置 → 权限 → Direct network protocols 开启 email_smtp）`,
    };
  }
  socket.setTimeout(20000, () => socket.destroy(new Error("SMTP 读写超时")));
  const session = new SmtpSession(socket);
  try {
    const greeting = await session.reply();
    if (greeting.code !== 220) throw new Error(`服务器问候异常（${greeting.code} ${greeting.text.slice(0, 120)}）`);
    const ehlo = await session.command("EHLO data-analysis-console", [250], "EHLO");
    if (!req.secure && !/STARTTLS/i.test(ehlo.text)) {
      // Fail closed: never send the mailbox credential over plaintext
      // (a STARTTLS-stripping attacker would capture it). Port 465
      // SSL or a STARTTLS-capable 587 server are the supported paths.
      throw new Error(
        `服务器 ${req.host}:${req.port} 未提供 STARTTLS，已拒绝明文发送邮箱密码；请改用 465 端口 SSL，或支持 STARTTLS 的 587 端口`,
      );
    }
    if (!req.secure) {
      await session.command("STARTTLS", [220], "STARTTLS");
      const upgraded = await new Promise<Socket>((resolve, reject) => {
        const t = tlsConnect({ socket, servername: req.host, timeout: 15000 });
        t.once("secureConnect", () => resolve(t as Socket));
        t.once("error", reject);
      });
      session.attach(upgraded);
      await session.command("EHLO data-analysis-console", [250], "EHLO（TLS 后）");
    }
    await session.command("AUTH LOGIN", [334], "AUTH LOGIN");
    await session.command(b64Utf8(req.user), [334], "SMTP 账号");
    await session.command(b64Utf8(req.password), [235], "SMTP 密码/授权码校验");
    await session.command(`MAIL FROM:<${req.from}>`, [250], "MAIL FROM");
    await session.command(`RCPT TO:<${req.to}>`, [250, 251], "RCPT TO");
    await session.command("DATA", [354], "DATA");
    const subject = `=?UTF-8?B?${b64Utf8(req.subject)}?=`;
    const body = b64Utf8(req.text).replace(/(.{76})/g, "$1\r\n");
    session.writeRaw(
      `From: ${req.from}\r\nTo: ${req.to}\r\nSubject: ${subject}\r\n` +
        `Date: ${new Date().toUTCString()}\r\nMIME-Version: 1.0\r\n` +
        `Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${body}\r\n.\r\n`,
    );
    const sent = await session.reply();
    if (sent.code !== 250) throw new Error(`邮件投递被拒绝（${sent.code} ${sent.text.slice(0, 160)}）`);
    try {
      await session.command("QUIT", [221], "QUIT");
    } catch {
      // already accepted; a rude QUIT does not unsend the mail
    }
    return { ok: true, detail: `已通过 ${req.host}:${req.port} 投递到 ${req.to}（服务器 250 ${sent.text.slice(0, 80)}）` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  } finally {
    session.destroy();
  }
}

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async sendSmtpEmail(req) {
    return sendSmtpEmailImpl(req);
  },
  async fetchFinraMargin() {
    const res = await fetch("https://www.finra.org/sites/default/files/2021-03/margin-statistics.xlsx", {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`FINRA xlsx HTTP ${res.status}`);
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length < 1000 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
      throw new Error("FINRA xlsx 返回非 Excel 文件（可能被拦截页替换）");
    }
    return { rows: parseFinraXlsx(buf) };
  },
});
