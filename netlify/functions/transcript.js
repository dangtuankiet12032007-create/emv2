// netlify/functions/transcript.js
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
    // 1. Lấy trang watch của YouTube để trích danh sách captionTracks
    const watchRes = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9"
      }
    });
    const html = await watchRes.text();

    const match = html.match(/"captions":(\{.*?\}),"videoDetails"/s);
    if (!match) {
      return {
        statusCode: 404,
        headers,
        body: JSON.stringify({ error: "Video này không có phụ đề công khai." })
      };
    }

    const captionsData = JSON.parse(match[1]);
    const tracks = captionsData?.playerCaptionsTracklistRenderer?.captionTracks || [];
    if (!tracks.length) {
      return {
        statusCode: 404,
        headers,
        body: JSON.stringify({ error: "Không tìm thấy track phụ đề nào." })
      };
    }

    // Ưu tiên track tiếng Anh (đặc biệt bản auto-generated vì thường có timestamp từng từ)
    const selected =
      tracks.find(t => t.languageCode === lang && t.kind === "asr") ||
      tracks.find(t => t.languageCode.startsWith("en") && t.kind === "asr") ||
      tracks.find(t => t.languageCode.startsWith("en")) ||
      tracks[0];

    // 2. Tải phụ đề định dạng json3 (chứa tOffsetMs từng từ)
    const json3Url = selected.baseUrl.includes("fmt=")
      ? selected.baseUrl.replace(/fmt=[^&]+/, "fmt=json3")
      : `${selected.baseUrl}&fmt=json3`;

    const subRes = await fetch(json3Url);
    const subJson = await subRes.json();

    // 3. Chuẩn hóa thành danh sách câu + mảng từ có thời gian bắt đầu/kết thúc chuẩn
    const segments = [];
    for (const ev of subJson.events || []) {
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

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        videoId,
        language: selected.languageCode,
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
