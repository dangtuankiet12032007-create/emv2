// netlify/functions/transcript.js
function extractJsonObject(source, marker) {
  const idx = source.indexOf(marker);
  if (idx === -1) return null;
  const start = source.indexOf("{", idx + marker.length);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else {
      if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(source.slice(start, i + 1));
          } catch {
            return null;
          }
        }
      }
    }
  }
  return null;
}

function decodeEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(parseInt(num, 10)));
}

function parseJson3(subJson) {
  const segments = [];
  for (const ev of subJson?.events || []) {
    if (!ev.segs) continue;
    const startMs = ev.tStartMs || 0;
    const durMs = ev.dDurationMs || 0;
    const words = [];
    let fullText = "";

    for (const seg of ev.segs) {
      const raw = (seg.utf8 || "").replace(/\n/g, " ");
      if (!raw.trim()) continue;
      const wordStartMs = startMs + (seg.tOffsetMs || 0);
      fullText += raw;
      words.push({
        text: raw.trim(),
        start: wordStartMs / 1000
      });
    }

    if (fullText.trim()) {
      for (let i = 0; i < words.length; i++) {
        const nextStart = words[i + 1]?.start ?? (startMs + durMs) / 1000;
        words[i].end = Math.max(words[i].start + 0.08, nextStart);
      }
      segments.push({
        start: startMs / 1000,
        end: (startMs + durMs) / 1000,
        text: fullText.trim().replace(/\s+/g, " "),
        words
      });
    }
  }
  return segments;
}

function parseTimedTextXml(xml) {
  const segments = [];
  const pushCue = (startMs, durMs, rawWords) => {
    const words = rawWords.filter(w => w.text.trim());
    if (!words.length) return;
    for (let i = 0; i < words.length; i++) {
      const nextStart = words[i + 1]?.start ?? (startMs + durMs) / 1000;
      words[i].end = Math.max(words[i].start + 0.08, nextStart);
    }
    segments.push({
      start: startMs / 1000,
      end: (startMs + durMs) / 1000,
      text: words.map(w => w.text).join(" ").replace(/\s+/g, " ").trim(),
      words
    });
  };

  // Định dạng srv3: <p t="ms" d="ms"><s t="offset">word</s>...</p>
  const pRegex = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
  let m;
  while ((m = pRegex.exec(xml)) !== null) {
    const attrs = m[1];
    const inner = m[2];
    const tMatch = attrs.match(/\bt="(\d+)"/);
    const dMatch = attrs.match(/\bd="(\d+)"/);
    if (!tMatch) continue;
    const startMs = parseInt(tMatch[1], 10);
    const durMs = dMatch ? parseInt(dMatch[1], 10) : 3000;

    const sRegex = /<s\b([^>]*)>([\s\S]*?)<\/s>/g;
    const sMatches = [...inner.matchAll(sRegex)];
    if (sMatches.length) {
      const words = sMatches.map(sm => {
        const offMatch = sm[1].match(/\bt="(\d+)"/);
        const offMs = offMatch ? parseInt(offMatch[1], 10) : 0;
        const text = decodeEntities(sm[2].replace(/<[^>]+>/g, "")).replace(/\n/g, " ").trim();
        return { text, start: (startMs + offMs) / 1000 };
      });
      pushCue(startMs, durMs, words);
    } else {
      const plain = decodeEntities(inner.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
      const tokens = plain.split(" ").filter(Boolean);
      const step = durMs / Math.max(1, tokens.length);
      const words = tokens.map((tok, i) => ({
        text: tok,
        start: (startMs + i * step) / 1000
      }));
      pushCue(startMs, durMs, words);
    }
  }

  if (segments.length) return segments;

  // Định dạng XML cũ: <text start="s" dur="s">...</text>
  const textRegex = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
  while ((m = textRegex.exec(xml)) !== null) {
    const attrs = m[1];
    const startMatch = attrs.match(/\bstart="([\d.]+)"/);
    const durMatch = attrs.match(/\bdur="([\d.]+)"/);
    if (!startMatch) continue;
    const startMs = parseFloat(startMatch[1]) * 1000;
    const durMs = (durMatch ? parseFloat(durMatch[1]) : 3) * 1000;
    const plain = decodeEntities(m[2].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    const tokens = plain.split(" ").filter(Boolean);
    const step = durMs / Math.max(1, tokens.length);
    const words = tokens.map((tok, i) => ({
      text: tok,
      start: (startMs + i * step) / 1000
    }));
    pushCue(startMs, durMs, words);
  }

  return segments;
}

async function fetchPlayerFromWatch(videoId) {
  const userAgent =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const res = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=en`, {
    headers: {
      "User-Agent": userAgent,
      "Accept-Language": "en-US,en;q=0.9",
      "Cookie": "CONSENT=YES+cb.20210328-17-p0.en+FX+417; SOCS=CAI"
    }
  });
  const html = await res.text();
  const apiKeyMatch = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/);
  const apiKey = apiKeyMatch ? apiKeyMatch[1] : null;
  const player =
    extractJsonObject(html, "ytInitialPlayerResponse =") ||
    extractJsonObject(html, 'window["ytInitialPlayerResponse"] =');
  const captionsOnly = !player ? extractJsonObject(html, '"captions":') : null;
  const hasConsentWall = html.includes("consent.youtube.com");

  return {
    player: player || (captionsOnly ? { captions: captionsOnly } : null),
    apiKey,
    userAgent,
    hasConsentWall
  };
}

async function fetchPlayerFromInnertube(videoId, apiKey, client) {
  const url = apiKey
    ? `https://www.youtube.com/youtubei/v1/player?key=${encodeURIComponent(apiKey)}&prettyPrint=false`
    : `https://www.youtube.com/youtubei/v1/player?prettyPrint=false`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": client.userAgent,
      "Accept-Language": "en-US,en;q=0.9"
    },
    body: JSON.stringify({
      context: {
        client: {
          clientName: client.clientName,
          clientVersion: client.clientVersion,
          hl: "en",
          gl: "US",
          ...(client.extra || {})
        }
      },
      videoId,
      contentCheckOk: true,
      racyCheckOk: true
    })
  });
  if (!res.ok) return null;
  return await res.json();
}

export async function handler(event) {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json; charset=utf-8"
  };

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers, body: "" };
  }

  const videoId = (event.queryStringParameters?.v || "").trim();
  const lang = (event.queryStringParameters?.lang || "en").trim();

  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: "Video ID không hợp lệ." })
    };
  }

  try {
    let tracks = [];
    let selectedUa =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    let lastPlayer = null;
    let hasConsentWall = false;

    // 1. Thử lấy từ trang watch (kèm cookie CONSENT + bộ bóc JSON chuẩn)
    const watch = await fetchPlayerFromWatch(videoId);
    hasConsentWall = watch.hasConsentWall;
    if (watch.player) {
      lastPlayer = watch.player;
      tracks = watch.player?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
      selectedUa = watch.userAgent;
    }

    // 2. Fallback sang YouTube Innertube API (ANDROID rồi WEB) nếu trang watch không có track
    if (!tracks.length) {
      const clients = [
        {
          clientName: "ANDROID",
          clientVersion: "20.10.38",
          userAgent: "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip",
          extra: { androidSdkVersion: 34 }
        },
        {
          clientName: "WEB",
          clientVersion: "2.20250101.00.00",
          userAgent: selectedUa
        }
      ];

      for (const client of clients) {
        try {
          const p = await fetchPlayerFromInnertube(videoId, watch.apiKey, client);
          if (!p) continue;
          lastPlayer = p;
          const t = p?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
          if (t.length) {
            tracks = t;
            selectedUa = client.userAgent;
            break;
          }
        } catch {
          // Bỏ qua client lỗi, thử client kế tiếp
        }
      }
    }

    if (!tracks.length) {
      const status = lastPlayer?.playabilityStatus?.status || "UNKNOWN";
      const reason = lastPlayer?.playabilityStatus?.reason || "";
      const isBotBlocked =
        status === "LOGIN_REQUIRED" ||
        /sign in to confirm|not a bot/i.test(reason) ||
        hasConsentWall;

      return {
        statusCode: isBotBlocked ? 403 : 404,
        headers,
        body: JSON.stringify({
          error: isBotBlocked
            ? `YouTube đang chặn IP máy chủ Netlify (${status}${reason ? ": " + reason : ""}).`
            : `Không tìm thấy phụ đề công khai (${status}${reason ? ": " + reason : ""}).`,
          playabilityStatus: status,
          reason
        })
      };
    }

    // Ưu tiên tiếng Anh (bản auto-generated trước để lấy timestamp từng từ)
    const selected =
      tracks.find(t => (t.languageCode || "") === lang && t.kind === "asr") ||
      tracks.find(t => (t.languageCode || "").startsWith("en") && t.kind === "asr") ||
      tracks.find(t => (t.languageCode || "").startsWith("en")) ||
      tracks[0];

    // 3. Tải phụ đề: thử json3 trước, nếu rỗng/XML thì tự chuyển qua đọc XML
    const json3Url = selected.baseUrl.includes("fmt=")
      ? selected.baseUrl.replace(/fmt=[^&]+/, "fmt=json3")
      : `${selected.baseUrl}&fmt=json3`;

    let segments = [];
    for (const url of [json3Url, selected.baseUrl]) {
      const subRes = await fetch(url, { headers: { "User-Agent": selectedUa } });
      if (!subRes.ok) continue;
      const bodyText = (await subRes.text()).trim();
      if (!bodyText) continue;

      if (bodyText.startsWith("{")) {
        segments = parseJson3(JSON.parse(bodyText));
      } else if (bodyText.startsWith("<")) {
        segments = parseTimedTextXml(bodyText);
      }
      if (segments.length) break;
    }

    if (!segments.length) {
      return {
        statusCode: 404,
        headers,
        body: JSON.stringify({ error: "Đã thấy track phụ đề nhưng YouTube trả về nội dung rỗng (có thể bị giới hạn tạm thời)." })
      };
    }

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        videoId,
        language: selected.languageCode || lang,
        isAuto: selected.kind === "asr",
        segments
      })
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: "Không thể bóc phụ đề: " + err.message })
    };
  }
}
