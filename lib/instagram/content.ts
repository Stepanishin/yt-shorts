/**
 * GPT-generated text for Instagram Reels (Brillo Latino, Spanish celebrity news):
 * headline for the red box, 4-5 short on-screen beats (last one a question),
 * caption and first comment. Also picks the best news of the day for Instagram.
 */

const MODEL = "gpt-5";

const MUSIC_CREDIT = "🎵 Music: Kevin MacLeod (incompetech.com) — CC BY 4.0";

export interface ReelContent {
  headline: string; // 2-5 words, uppercase in render
  beats: string[]; // 4-5 short phrases, last is a question
  caption: string; // full caption incl. hashtags + music credit
  firstComment: string;
}

async function chatJSON<T>(system: string, user: string): Promise<T> {
  const OpenAI = (await import("openai")).default;
  const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const response = await openai.chat.completions.create({
    model: MODEL,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  });
  const raw = response.choices[0]?.message?.content?.trim() || "";
  return JSON.parse(raw) as T;
}

export async function generateReelContent(title: string, summary: string): Promise<ReelContent> {
  const prompt = `Noticia de prensa del corazón española:
Título: ${title}
Resumen: ${summary}

Crea el texto para un Reel de Instagram (audiencia: mujeres 50+ de España y Latinoamérica).

REGLAS DE HECHOS: usa SOLO datos presentes en el título y el resumen. No inventes fechas, cifras, lugares ni citas.

Devuelve JSON:
{
  "headline": "2-5 palabras, gancho con intriga (ej: 'REUNIÓN SECRETA EN BALMORAL'). Máx 32 caracteres.",
  "beats": ["4 o 5 frases cortas que cuentan la historia en orden. Cada una máx 55 caracteres. Nombra a la persona en la primera. La ÚLTIMA es una pregunta que invite a comentar."],
  "caption": "1-2 frases con emoji inicial que resumen la noticia y nombran a los protagonistas, luego línea en blanco, luego una pregunta + 👇, luego línea en blanco, luego 4-5 hashtags (nombres de los protagonistas + #famosos #noticiasdefamosos). Sin la línea de música.",
  "firstComment": "Emoji + pregunta corta distinta a la del caption + ' 💬 Envíaselo a una amiga que ...' (completa de forma natural según el tema)"
}`;

  const data = await chatJSON<Partial<ReelContent>>(
    "Eres redactora de redes sociales de prensa del corazón española. Respondes solo JSON válido.",
    prompt
  );

  const headline = (data.headline || "").trim().replace(/^['"]|['"]$/g, "");
  const beats = (Array.isArray(data.beats) ? data.beats : [])
    .map((b) => String(b).trim())
    .filter(Boolean)
    .slice(0, 5);
  const caption = (data.caption || "").trim();
  const firstComment = (data.firstComment || "").trim();

  if (!headline || beats.length < 3 || !caption) {
    throw new Error(`Reel content incomplete: ${JSON.stringify(data)}`);
  }

  return {
    headline: headline.slice(0, 40),
    beats,
    caption: `${caption.slice(0, 1900)}\n\n${MUSIC_CREDIT}`,
    firstComment,
  };
}

export interface ReelCandidate {
  id: string;
  title: string;
}

/**
 * Picks the candidate most likely to perform on Instagram Reels.
 * Falls back to the first (newest) candidate on any error.
 */
export async function pickBestForInstagram(candidates: ReelCandidate[]): Promise<string> {
  if (candidates.length <= 1) return candidates[0]?.id;
  try {
    const list = candidates.map((c, i) => `${i}. ${c.title}`).join("\n");
    const data = await chatJSON<{ index: number; reason?: string }>(
      "Eres editora de redes sociales de prensa del corazón. Respondes solo JSON válido.",
      `Elige UNA noticia para publicar hoy como Reel de Instagram.

Prioriza, en este orden:
1. Intriga o conflicto (secreto, ruptura, enfrentamiento, "quién fue", reconciliación). Evita noticias sin tensión.
2. Protagonista muy conocido por todas las edades en España y Latinoamérica.
3. Evita muertes y enfermedades graves salvo que haya una revelación fuerte.

Noticias:
${list}

Devuelve {"index": <número>, "reason": "<breve>"}`
    );
    const pick = candidates[data.index];
    if (pick) {
      console.log(`📸 IG pick #${data.index}: ${pick.title} — ${data.reason || ""}`);
      return pick.id;
    }
  } catch (error) {
    console.error("pickBestForInstagram failed, using newest:", error);
  }
  return candidates[0].id;
}

export interface SubjectBox {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

/**
 * Rough bounding box (fractions 0-1) around all faces in the photo, so the
 * crop keeps every person. Returns null when unavailable.
 */
export async function detectSubjectBox(imageUrl: string): Promise<SubjectBox | null> {
  try {
    const OpenAI = (await import("openai")).default;
    const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    const response = await openai.chat.completions.create({
      model: MODEL,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: 'Localiza cada cara humana visible (solo la cabeza: de la frente/pelo a la barbilla, sin hombros). Devuelve JSON {"faces":[{"x0","x1","y0","y1"}]} con fracciones 0-1 de la anchura/altura de la imagen (origen arriba-izquierda). Ignora caras diminutas del fondo. Si no hay caras, devuelve el sujeto principal como única entrada.',
            },
            { type: "image_url", image_url: { url: imageUrl } },
          ],
        },
      ],
    });
    const parsed = JSON.parse(response.choices[0]?.message?.content || "{}") as { faces?: SubjectBox[] };
    const faces = (parsed.faces || []).filter(
      (f) =>
        [f.x0, f.x1, f.y0, f.y1].every((v) => typeof v === "number" && v >= 0 && v <= 1) &&
        f.x1 > f.x0 &&
        f.y1 > f.y0
    );
    if (faces.length === 0) return null;
    return {
      x0: Math.min(...faces.map((f) => f.x0)),
      x1: Math.max(...faces.map((f) => f.x1)),
      y0: Math.min(...faces.map((f) => f.y0)),
      y1: Math.max(...faces.map((f) => f.y1)),
    };
  } catch (error) {
    console.error("detectSubjectBox failed:", error);
    return null;
  }
}
