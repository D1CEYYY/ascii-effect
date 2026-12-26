/* ==========================================================
   shaders.js: программы для видеокарты (язык GLSL).

   Обычный код двигает символы по очереди. Шейдер запускается
   для ВСЕХ символов одновременно, поэтому их могут быть
   десятки тысяч, со свечением и объёмом, без тормозов.

   Вершинный шейдер (…_VERTEX)  решает, ГДЕ стоит точка
   Фрагментный шейдер (…_FRAGMENT) решает, какого она ЦВЕТА
   ========================================================== */

const MAX_BLASTS = 6; // столько взрывов может идти одновременно

/* ---------- Общая часть: нужна и символам, и фото ---------- */
const SHADER_COMMON = `#version 300 es
precision highp float;
precision highp int;

uniform vec2 uFrame;      // размер кадра
uniform float uTime;      // секунда анимации
uniform float uOut;       // когда начинается распад
uniform float uWave;
uniform vec2 uObject;     // размер самой картинки в кадре
uniform float uFlow;      // музыкальное время: громко бежит, тихо стоит
uniform vec4 uBands;      // бас, середина, тарелки, настроение
uniform float uSpectrum[32]; // громкость 32 частот
uniform float uStretch;   // 1: растягивание под звук включено
uniform vec2 uTurn;       // поворот камеры: влево-вправо, вверх-вниз
uniform float uZoom;
uniform vec4 uBlasts[${MAX_BLASTS}]; // возраст, сила, вид взрыва, случайное число

#define FLY 1.5
#define DISTANCE (uFrame.y * 1.15)  // от камеры до картинки

float hash(float n) { return fract(sin(n * 127.1 + 311.7) * 43758.5453); }
float smoothUp(float a, float b, float x) { return smoothstep(a, b, x); }
mat2 turn(float a) { float s = sin(a), c = cos(a); return mat2(c, -s, s, c); }

// Плавное течение, как дым: соседние точки плывут почти одинаково
vec3 flow(vec3 p) {
  vec3 a = vec3(sin(p.z) + cos(p.y), sin(p.x) + cos(p.z), sin(p.y) + cos(p.x));
  p = p * 2.1 + a * 0.7;
  return a + 0.5 * vec3(sin(p.z) + cos(p.y), sin(p.x) + cos(p.z), sin(p.y) + cos(p.x));
}

// Удар: мгновенный разлёт, долгий мягкий возврат
float hit(float age) {
  if (age <= 0.0) return 0.0;
  if (age < 0.09) return 1.0 - pow(1.0 - age / 0.09, 3.0);
  return pow(1.0 - clamp((age - 0.09) / 0.6, 0.0, 1.0), 3.0);
}

// Камера: поворот и перспектива. Ближние точки крупнее дальних
vec4 project(vec3 p, out float scale) {
  p.xz = turn(uTurn.x) * p.xz;
  p.yz = turn(uTurn.y) * p.yz;
  float depth = max(DISTANCE - p.z, 1.0);
  scale = DISTANCE / depth * uZoom;
  if (p.z > DISTANCE * 0.93) scale = 0.0;      // уже за спиной у камеры
  return vec4(p.xy * scale * 2.0 / uFrame, 0.0, 1.0);
}

// Лампа медленно ходит вокруг объекта. slope: наклон поверхности
float lamp(vec2 slope) {
  vec3 normal = normalize(vec3(-slope, 1.0));
  vec3 main = normalize(vec3(sin(uFlow * 0.9) * 1.3, 0.7, 0.75));
  float side = max(dot(normal, main), 0.0);
  float rim = pow(1.0 - normal.z, 1.5);         // светящийся контур
  return 0.3 + 0.95 * side * side + rim * 1.3;
}

// Живая волна по поверхности, когда картинка собрана
float ripple(vec2 p) {
  return (sin(length(p) * 0.011 - uFlow * 2.6) + 0.6 * sin(p.y * 0.008 + uFlow * 1.7))
    * uWave * uFrame.x * 0.022 * (1.0 + uBands.x * 1.5);
}

/* Объект как эквалайзер: внизу бас, вверху тарелки.
   Каждая высота слышит свою частоту */
float hear(float y) {
  float place = clamp(y / uObject.y + 0.5, 0.0, 1.0) * 31.0;
  int i = int(place);
  float level = mix(uSpectrum[i], uSpectrum[min(i + 1, 31)], fract(place));
  return level * level * (1.5 - 0.5 * level); // тихое почти не видно, громкое заметно
}

/* Танец: одинаковый для фото и символов, чтобы они не разъезжались */
vec3 dance(vec3 p) {
  float level = hear(p.y) * uStretch;
  p.z += level * uFrame.x * 0.13;                         // громкая частота выпирает вперёд
  p.x *= 1.0 + level * 0.13;                              // и расширяется
  p.xy *= 1.0 + uBands.x * 0.07;                          // бас качает всё целиком
  p.xz = turn(sin(p.y / uFrame.y * 5.0 - uFlow * 2.4) * uBands.y * 0.32) * p.xz; // мелодия скручивает
  return p;
}
`;

/* ---------- Символы ---------- */
const GLYPH_VERTEX = SHADER_COMMON + `
in vec2 aCorner;          // угол квадратика символа
in vec3 aHome;            // место на картинке
in vec4 aSeed;            // четыре случайных числа, у каждого символа свои
in vec3 aInfo;            // яркость, вид (0 обычный, 1 цветной, 2 пыль), очередь вылета
in vec2 aSlope;           // наклон поверхности в этом месте

uniform float uCell;
uniform float uCount;     // сколько символов в наборе
uniform float uFlicker;
uniform float uMotion;    // 0 дождь, 1 вихрь, 2 взрыв, 3 ветер
uniform vec3 uColor;

out vec2 vUv;
flat out float vGlyph;
flat out vec3 vColor;
flat out float vBlur;

/* Откуда прилетает символ. far: 1 далеко, 0 дома */
vec3 arrive(vec3 home, float far) {
  vec3 spread = aSeed.xyz - 0.5;
  vec3 p;
  if (uMotion < 0.5) {
    p = home + vec3(spread.x * 0.15 * uFrame.x, uFrame.y * (0.9 + aSeed.x * 0.8), spread.z * uFrame.y * 1.3) * far;
  } else if (uMotion < 1.5) {
    float angle = aSeed.y * 6.283;
    float radius = uFrame.x * (0.25 + 0.75 * aSeed.x);
    vec3 galaxy = vec3(cos(angle) * radius, spread.z * uFrame.y * 0.3, sin(angle) * radius);
    p = mix(home, galaxy, far);
    p.xz = turn(far * far * 5.0) * p.xz;
    p.xy = turn(far * 0.7) * p.xy;
  } else if (uMotion < 2.5) {
    vec3 away = normalize(vec3(home.xy / uFrame.x, 0.25) + spread * 1.6);
    p = home * (1.0 - far) + away * sin((1.0 - far) * 3.1416) * uFrame.y * 0.45 * (0.3 + aSeed.x);
  } else {
    p = home + vec3(-uFrame.x * (1.2 + aSeed.x), spread.y * uFrame.y * 0.5, spread.z * uFrame.y) * far;
  }
  return p + flow(home * 0.004 + vec3(0.0, 0.0, uTime * 0.5)) * uFrame.x * 0.16 * far;
}

/* Куда улетает в конце */
vec3 leave(vec3 p, float far) {
  vec3 spread = aSeed.xyz - 0.5;
  vec3 way = flow(p * 0.005 + aSeed.x) * uFrame.x * 0.35 + spread * uFrame.x * 0.5;
  if (uMotion < 0.5) way.y -= uFrame.y * (0.5 + aSeed.x);
  else if (uMotion < 1.5) p.xy = turn(far * (1.0 + aSeed.y * 2.0)) * p.xy;
  else if (uMotion < 2.5) way.xy += p.xy * 2.5;
  else way.x += uFrame.x * (0.7 + aSeed.x);
  way.z += DISTANCE * 0.8 * aSeed.w * aSeed.w;   // часть летит прямо в камеру
  return p + way * far;
}

void main() {
  float light = aInfo.x;
  bool isDust = aInfo.y > 1.5;
  bool isAccent = aInfo.y > 0.5 && !isDust;
  vec3 p = aHome;
  float energy = 0.0;     // насколько символ «раскалён» движением
  float shown = 1.0;

  if (isDust) {
    p += flow(aHome * 0.002 + uFlow * 0.15) * uFrame.x * 0.09;
    p.xy *= 1.0 + uBands.x * 0.12;
    shown = smoothUp(0.0, 1.5, uTime) * (1.0 - smoothUp(uOut, uOut + 1.4, uTime));
  } else {
    float start = uTime - aInfo.z;
    float far = pow(1.0 - clamp(start / FLY, 0.0, 1.0), 3.0);
    p.z += ripple(aHome.xy) * (1.0 - far);

    // Музыка двигает символ
    float level = hear(aHome.y);
    p = mix(p, dance(p), 1.0 - far);
    // Иглы эквалайзера: немногие символы вылетают в стороны на громкой частоте
    p.x += sign(aHome.x + 0.01) * pow(aSeed.w, 7.0) * level * uStretch * uFrame.x * 0.42 * (1.0 - far);
    // Тихое место: объект распускается в облако. Громкое: собирается обратно
    float loose = pow(1.0 - uBands.w, 1.4) * (1.0 - far);
    p += (flow(aHome * 0.004 + uTime * 0.12) * 0.13 + (aSeed.xyz - 0.5) * 0.2) * uFrame.x * loose;

    p = arrive(p, far);
    energy = max(far * 0.8, level * level * 0.62 * aSeed.y);
    shown = smoothUp(0.0, 0.3, start);
  }

  /* Взрывы. Четыре разных вида сменяют друг друга */
  float radius = length(aHome.xy) / uFrame.y;
  vec3 spread = aSeed.xyz - 0.5;
  for (int i = 0; i < ${MAX_BLASTS}; i++) {
    vec4 blast = uBlasts[i];
    if (blast.y <= 0.0) continue;
    float s;
    if (blast.z < 0.5) {                          // ударная волна от центра
      s = hit(blast.x - radius * 0.3) * blast.y;
      vec3 way = normalize(vec3(aHome.xy / uFrame.x, 0.35) + spread * 1.3);
      p += way * s * uFrame.x * (0.06 + 0.75 * pow(aSeed.w, 4.0));
    } else if (blast.z < 1.5) {                   // скручивание
      s = hit(blast.x - radius * 0.12) * blast.y;
      p.xy = turn(s * (1.5 - radius * 1.6)) * p.xy * (1.0 + s * 0.35 * aSeed.x);
      p.z += s * spread.z * uFrame.x * 0.9;
    } else if (blast.z < 2.5) {                   // разрез на полосы
      s = hit(blast.x) * blast.y;
      float slab = floor(aHome.y / (uFrame.y * 0.035));
      p.x += (hash(slab + blast.w * 91.0) - 0.5) * uFrame.x * 0.75 * s;
      p.z += (hash(slab * 1.7 + blast.w * 37.0) - 0.5) * uFrame.x * 0.7 * s;
    } else {                                      // вылет в камеру
      s = hit(blast.x - aSeed.y * 0.06) * blast.y;
      p.z += s * DISTANCE * 0.85 * pow(aSeed.w, 3.0);
      p.xy *= 1.0 + s * 0.22;
    }
    p += flow(aHome * 0.006 + blast.w * 7.0) * s * uFrame.x * 0.05;
    energy = max(energy, s * (0.45 + 0.55 * aSeed.w));
  }

  float gone = clamp((uTime - uOut - aInfo.z * 0.35) / 1.1, 0.0, 1.0);
  if (!isDust && gone > 0.0) {
    p = leave(p, gone * gone);
    energy = max(energy, gone);
    shown *= 1.0 - gone * gone;
  }

  float scale;
  vec4 place = project(p, scale);
  float size = uCell * scale * (0.95 + energy * 0.7 * aSeed.x);
  if (isAccent) {
    // Цветной знак живёт полторы секунды: вырос, пожил, пропал
    float life = fract(uTime / 1.5 + aSeed.y);
    size *= mix(1.3, 3.4, step(0.7, aSeed.x)) * smoothUp(0.0, 0.12, life) * (1.0 - smoothUp(0.85, 1.0, life));
  }
  if (isDust) size *= (0.7 + aSeed.x) * (1.0 + uBands.x * 0.8);
  else size *= 1.0 + hear(aHome.y) * 0.35;

  gl_Position = place + vec4(aCorner * size * 2.0 / uFrame, 0.0, 0.0);
  if (shown <= 0.003 || scale <= 0.0) gl_Position = vec4(9.0);  // не видно: не рисуем

  // В полёте символы сменяются быстро, дома с выбранной скоростью
  float rate = mix(uFlicker * 5.0, 14.0, step(0.05, energy));
  vGlyph = floor(hash(aSeed.w * 913.0 + floor(mix(uFlow, uTime, step(0.4, energy)) * rate + aSeed.x * 10.0)) * uCount);
  vUv = aCorner + 0.5;

  // Не в фокусе: дальше и ближе картинки символы размыты, как в объективе
  vBlur = clamp((abs(p.z) - uFrame.x * 0.16) / DISTANCE * 9.0, 0.0, 3.5);

  // Цвет: спокойный символ холодно-белый, раскалённый вспыхивает
  vec3 electric = mix(uColor, vec3(0.25, 0.65, 1.0), 0.4);
  vec3 calm = mix(vec3(0.42, 0.6, 1.0), vec3(1.0), light) * (0.15 + 0.85 * light) * lamp(aSlope) * (0.7 + 0.9 * hear(aHome.y));
  vec3 hot = mix(electric * 1.6, vec3(1.9), smoothUp(0.45, 1.0, energy * (0.6 + 0.6 * aSeed.y)));
  vec3 color = mix(calm, hot, clamp(energy * 1.7, 0.0, 1.0));

  // Полоса света, которая пробегает по картинке наискосок
  float sweep = fract(uFlow / 2.7) * 3.4 - 1.7;
  float ray = exp(-pow((aHome.y * 1.2 + aHome.x * 0.6) / uFrame.y * 2.0 - sweep, 2.0) * 60.0);
  color += vec3(0.5, 0.7, 1.0) * ray * light * 1.1;

  // Тарелки зажигают искры: каждый раз на новых символах
  float spark = step(1.0 - uBands.z * uBands.z * 0.09, hash(aSeed.z * 531.0 + floor(uTime * 16.0)));
  if (!isDust) color += vec3(1.3, 1.6, 2.2) * spark;

  // Как в режиме Difference: на тёмном цвет знака, на светлом обратный ему
  if (isAccent) color = mix(electric * 2.0, (1.0 - uColor) * 1.5, step(0.45, light));
  if (isDust) color = electric * (0.12 + 0.3 * aSeed.z) * (1.0 + uBands.x * 2.0);

  vColor = color * shown / (1.0 + vBlur * 0.55);
}
`;

const GLYPH_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
flat in float vGlyph;
flat in vec3 vColor;
flat in float vBlur;
uniform sampler2D uAtlas;
uniform float uCount;
out vec4 result;
void main() {
  vec2 uv = vec2((vGlyph + clamp(vUv.x, 0.02, 0.98)) / uCount, vUv.y);
  // textureLod берёт уменьшенную копию: бесплатное размытие
  result = vec4(vColor * textureLod(uAtlas, uv, vBlur).r, 1.0);
}`;

/* ---------- Фото: гибкая сетка с рельефом ---------- */
const PHOTO_VERTEX = SHADER_COMMON + `
in vec2 aPoint;               // от 0 до 1
uniform vec2 uSize;
uniform float uDepth;
uniform sampler2D uRelief;
out vec2 vUv;
out float vDim;
out float vLamp;
out float vHear;
float rise(vec2 uv) { return textureLod(uRelief, vec2(uv.x, 1.0 - uv.y), 0.0).r; }
void main() {
  vUv = aPoint;
  vec2 e = vec2(0.02, 0.012);
  vLamp = lamp(vec2(rise(aPoint + vec2(e.x, 0)) - rise(aPoint - vec2(e.x, 0)), rise(aPoint + vec2(0, e.y)) - rise(aPoint - vec2(0, e.y))) * 3.5);
  vec3 p = vec3((aPoint - 0.5) * uSize, 0.0);
  p.z = (textureLod(uRelief, vec2(aPoint.x, 1.0 - aPoint.y), 0.0).r - 0.4) * uDepth;
  p.z += ripple(p.xy);
  p = dance(p);
  p.z -= uFrame.x * 0.008;
  float dim = pow(1.0 - uBands.w, 1.4) * 0.75;   // в тихом месте фото гаснет
  vHear = hear((aPoint.y - 0.5) * uObject.y);
  float radius = length(p.xy) / uFrame.y;
  for (int i = 0; i < ${MAX_BLASTS}; i++) {
    vec4 blast = uBlasts[i];
    if (blast.y <= 0.0) continue;
    float s = hit(blast.x - (blast.z < 0.5 ? radius * 0.3 : 0.0)) * blast.y;
    if (blast.z > 0.5 && blast.z < 1.5) p.xy = turn(s * (1.5 - radius * 1.6)) * p.xy;
    dim = max(dim, s);
  }
  vDim = dim;
  float scale;
  gl_Position = project(p, scale);
}`;

const PHOTO_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
in float vDim;
in float vLamp;
in float vHear;
uniform sampler2D uPhoto;
uniform float uBright;
uniform float uTime;
uniform float uOut;
uniform vec2 uGrid;
uniform vec3 uColor;
out vec4 result;
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
void main() {
  float light = texture(uPhoto, vec2(vUv.x, 1.0 - vUv.y)).r;

  // Проявляется пятнами, по клеткам, с раскалённым краем
  vec2 cell = floor(vUv * uGrid);
  float order = noise(cell * 0.07) * 0.75 + hash(cell) * 0.25;
  float progress = smoothstep(1.7, 3.1, uTime) * 1.25 - smoothstep(uOut - 0.1, uOut + 0.7, uTime) * 1.25;
  float shown = smoothstep(0.0, 0.1, progress - order);
  float edge = shown * (1.0 - smoothstep(0.08, 0.24, progress - order));

  vec3 tone = mix(vec3(0.35, 0.58, 1.0), vec3(0.94, 0.97, 1.0), smoothstep(0.15, 0.95, light * vLamp)) * pow(light, 1.8) * vLamp;
  vec3 electric = mix(uColor, vec3(0.25, 0.65, 1.0), 0.4);
  vec3 color = tone * uBright * shown * (1.0 - 0.97 * clamp(vDim * 1.9, 0.0, 1.0));
  color *= 0.75 + 0.7 * vHear;                    // громкая частота светится
  color += electric * light * vHear * vHear * 0.35 * shown;
  color += electric * edge * light * 1.8;
  result = vec4(color, 1.0);
}`;

/* ---------- Обработка готового кадра ---------- */
const SCREEN_VERTEX = `#version 300 es
in vec2 aPoint;
out vec2 vUv;
void main() { vUv = aPoint; gl_Position = vec4(aPoint * 2.0 - 1.0, 0.0, 1.0); }`;

// Шлейф: новый кадр поверх угасающего прошлого
const TRAIL_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uNew, uOld;
uniform float uKeep;
out vec4 result;
void main() {
  vec2 back = (vUv - 0.5) * 0.997 + 0.5;       // шлейф чуть расходится от центра
  result = vec4(max(texture(uNew, vUv).rgb, texture(uOld, back).rgb * uKeep - 0.002), 1.0);
}`;

// Уменьшение и увеличение с размытием. Так делают свечение в играх
const DOWN_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uNew;
uniform vec2 uPixel;
uniform float uCut;
out vec4 result;
vec3 take(vec2 d) { vec3 c = texture(uNew, vUv + d * uPixel).rgb; return max(c - uCut, 0.0); }
void main() {
  result = vec4(take(vec2(0)) * 0.25 + (take(vec2(1, 0)) + take(vec2(-1, 0)) + take(vec2(0, 1)) + take(vec2(0, -1))) * 0.125
    + (take(vec2(1, 1)) + take(vec2(-1, 1)) + take(vec2(1, -1)) + take(vec2(-1, -1))) * 0.0625, 1.0);
}`;

const FINAL_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uNew;
uniform sampler2D uBloom0, uBloom1, uBloom2, uBloom3, uBloom4;
uniform vec2 uFrame;
uniform float uGlow, uShift, uPulse, uBass, uTime, uAlive;
uniform vec3 uColor;
out vec4 result;

vec3 bloom(vec2 uv) {
  return texture(uBloom0, uv).rgb * 0.5 + texture(uBloom1, uv).rgb * 0.6 + texture(uBloom2, uv).rgb * 0.7
    + texture(uBloom3, uv).rgb * 0.8 + texture(uBloom4, uv).rgb * 0.9;
}

void main() {
  vec2 fromCenter = vUv - 0.5;

  // На ударе красный и синий расходятся к краям, как в старом объективе
  vec2 shift = fromCenter * (0.0025 + uShift * 0.022);
  vec3 color;
  color.r = texture(uNew, vUv + shift).r;
  color.g = texture(uNew, vUv).g;
  color.b = texture(uNew, vUv - shift).b;

  vec3 electric = mix(uColor, vec3(0.15, 0.45, 1.0), 0.5);
  color += bloom(vUv) * uGlow * (1.0 + uPulse * 0.9);

  // Мягкий синий туман за объектом, дышит под бас
  float fog = exp(-dot(fromCenter * vec2(uFrame.x / uFrame.y, 1.0), fromCenter * vec2(uFrame.x / uFrame.y, 1.0)) * 11.0);
  color += electric * fog * (0.10 + 0.10 * uBass + 0.12 * uPulse) * uAlive;

  color *= 1.0 - smoothstep(0.45, 0.95, length(fromCenter)) * 0.65;  // затемнение по краям
  color = color * (2.51 * color + 0.03) / (color * (2.43 * color + 0.59) + 0.14); // плёночный контраст
  float grain = fract(sin(dot(vUv * uFrame + fract(uTime) * 91.0, vec2(12.9898, 78.233))) * 43758.5453);
  color += (grain - 0.5) * 0.025 * uAlive;
  result = vec4(color, 1.0);
}`;
