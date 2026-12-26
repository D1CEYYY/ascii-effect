/* ==========================================================
   music.js: разбираем трек, чтобы картинка двигалась под него.

   Ещё до запуска узнаём про каждый момент трека:
     spectrum   громкость 32 частот, от баса до тарелок
     beats      когда бьёт бочка и когда малый барабан
     mood       тихое сейчас место или громкое (от 0 до 1)
     flow       «музыкальное время»: в громком месте идёт быстро,
                в тихом почти стоит
   Всё известно заранее, поэтому картинка не запаздывает.
   ========================================================== */

const STEP = 0.02;          // смотрим на звук 50 раз в секунду
const MIN_GAP = 0.2;        // чаще двух одинаковых ударов не бывает
const MIN_POWER = 0.4;      // слабее этого уже не барабан, а просто нота
const SOUND_RATE = 22050;
const BANDS = 32;           // столько же частот в shaders.js
const WINDOW = 1024;        // сколько отсчётов звука берём за раз

const average = (list) => list.reduce((sum, value) => sum + value, 0) / (list.length || 1);

// Значение, выше которого только самые большие. part 0.95: верхние 5%
function getHigh(list, part) {
  const sorted = Float32Array.from(list).sort();
  return sorted[Math.floor((sorted.length - 1) * part)] || 0;
}

/* Преобразование Фурье: превращает кусочек звука в список частот.
   Это готовый известный алгоритм (FFT), менять его не нужно */
function fft(real, imaginary) {
  const size = real.length;
  for (let i = 1, j = 0; i < size; i++) {
    let bit = size >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) [real[i], real[j]] = [real[j], real[i]];
  }
  for (let length = 2; length <= size; length *= 2) {
    const angle = -2 * Math.PI / length;
    const stepR = Math.cos(angle);
    const stepI = Math.sin(angle);
    for (let start = 0; start < size; start += length) {
      let r = 1;
      let im = 0;
      for (let a = start, b = start + length / 2; b < start + length; a++, b++) {
        const tr = real[b] * r - imaginary[b] * im;
        const ti = real[b] * im + imaginary[b] * r;
        real[b] = real[a] - tr;
        imaginary[b] = imaginary[a] - ti;
        real[a] += tr;
        imaginary[a] += ti;
        [r, im] = [r * stepR - im * stepI, r * stepI + im * stepR];
      }
    }
  }
}

// Звук в моно и с одинаковой частотой, какой бы файл ни пришёл
async function getSamples(buffer) {
  const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(buffer.duration * SOUND_RATE)), SOUND_RATE);
  const source = offline.createBufferSource();
  source.buffer = buffer;
  source.connect(offline.destination);
  source.start();
  return (await offline.startRendering()).getChannelData(0);
}

/* Громкость каждой из 32 частот в каждый момент */
function measureSpectrum(samples) {
  const hop = Math.round(SOUND_RATE * STEP);
  const count = Math.ceil(samples.length / hop);
  const raw = Array.from({ length: BANDS }, () => new Float32Array(count));

  // Границы частот: от 40 Гц до 9000 Гц. Ухо слышит так же, шаг всё шире
  const edges = Array.from({ length: BANDS + 1 }, (_, i) => 40 * (9000 / 40) ** (i / BANDS) / SOUND_RATE * WINDOW);
  const soft = Float32Array.from({ length: WINDOW }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / WINDOW));

  for (let moment = 0; moment < count; moment++) {
    const real = new Float32Array(WINDOW);
    const imaginary = new Float32Array(WINDOW);
    const start = moment * hop - WINDOW / 2;
    for (let i = 0; i < WINDOW; i++) real[i] = (samples[start + i] || 0) * soft[i];
    fft(real, imaginary);

    for (let band = 0; band < BANDS; band++) {
      const from = Math.max(1, Math.floor(edges[band]));
      const to = Math.max(from + 1, Math.ceil(edges[band + 1]));
      let top = 0;
      for (let k = from; k < to; k++) top = Math.max(top, Math.hypot(real[k], imaginary[k]));
      raw[band][moment] = top;
    }
  }
  return raw;
}

// Делим на обычный максимум: тихий трек работает так же, как громкий
function toScale(list) {
  const top = getHigh(list, 0.97) || 1;
  return list.map((value) => Math.min(1, value / top));
}

/* Взлетает сразу, опускается плавно. Без этого картинка дрожит */
function soften(list, fall) {
  let now = 0;
  return list.map((value) => { now = Math.max(value, now * fall); return now; });
}

// Средняя громкость группы частот
function mixBands(bands, from, to) {
  const part = bands.slice(from, to);
  return part[0].map((_, moment) => part.reduce((sum, band) => sum + band[moment], 0) / part.length);
}

/* Удар это не громкий звук, а РЕЗКИЙ рост громкости */
function getJumps(list) {
  return list.map((value, i) => Math.max(0, value - list[Math.max(0, i - 2)]));
}

function findHits(jumps, kind) {
  const top = getHigh(jumps, 0.985) || 1;
  const around = Math.round(0.7 / STEP);
  const hits = [];
  for (let i = 0; i < jumps.length; i++) {
    if (jumps[i] < 0.08 || jumps[i] < Math.max(...jumps.subarray(Math.max(0, i - 3), i + 4))) continue; // не вершина
    if (jumps[i] < average(jumps.subarray(Math.max(0, i - around), i + around)) * 2) continue;           // обычный шум
    const hit = { time: i * STEP, power: Math.min(1, jumps[i] / top), rank: jumps[i] / top, kind };
    const last = hits[hits.length - 1];
    if (!last || hit.time - last.time >= MIN_GAP) hits.push(hit);
    else if (hit.power > last.power) hits[hits.length - 1] = hit; // из двух рядом берём сильный
  }
  return hits.filter((hit) => hit.power >= MIN_POWER);
}

/* Настроение: громкость за полторы секунды, а не за миг */
function findMood(loud) {
  const half = Math.round(0.75 / STEP);
  const sums = new Float32Array(loud.length + 1);
  loud.forEach((value, i) => { sums[i + 1] = sums[i] + value; });
  const slow = loud.map((_, i) => {
    const a = Math.max(0, i - half);
    const b = Math.min(loud.length, i + half);
    return (sums[b] - sums[a]) / (b - a);
  });
  const low = getHigh(slow, 0.05);
  const high = getHigh(slow, 0.85) || 1;
  // Если весь трек одинаковый, тихих мест в нём нет: картинка остаётся собранной
  const difference = limit((1 - low / high) * 1.6 - 0.25);
  return slow.map((value) => 1 - (1 - limit((value - low) / (high - low || 1))) * difference);
}

/* Дроп: место, после которого музыка заметно громче, чем до него */
function findDrop(loud, hits) {
  const size = Math.round(4 / STEP);
  let best = 0;
  let bestScore = -1;
  for (let i = 0; i < loud.length; i += 10) {
    const after = average(loud.subarray(i, i + size));
    const before = i === 0 ? after : average(loud.subarray(Math.max(0, i - size), i));
    const score = after + (after - before) * 1.5;
    if (score > bestScore) { bestScore = score; best = i * STEP; }
  }
  const near = hits.filter((hit) => Math.abs(hit.time - best) < 1);
  near.sort((a, b) => Math.abs(a.time - best) - Math.abs(b.time - best));
  return near[0] ? near[0].time : best;
}

function analyze(samples) {
  const raw = measureSpectrum(samples);
  const bands = raw.map(toScale);

  const bass = mixBands(bands, 0, 8);       // бочка и бас, до 155 Гц
  const middle = mixBands(bands, 12, 23);   // голос и мелодия
  const top = mixBands(bands, 25, 32);      // тарелки
  const loud = mixBands(bands, 0, BANDS);

  // Малый барабан слышно и внизу, и вверху сразу. У тарелки низа нет
  // Удары ищем по сырой громкости: в шкале от 0 до 1 бочка и тихая нота равны
  const toPart = (list) => { const most = getHigh(list, 0.998) || 1; return list.map((value) => value / most); };
  const rawTop = toPart(mixBands(raw, 23, 32));
  const lowJumps = getJumps(toPart(mixBands(raw, 8, 15)));
  const topJumps = getJumps(rawTop);

  // Тарелка щёлкает и сразу молчит, малый барабан ещё шумит:
  // слушаем, что осталось через 0,06 секунды после удара
  const tail = rawTop.map((_, i) => average(rawTop.subarray(i + 3, i + 6)));
  const longTail = getHigh(tail, 0.97) * 0.4;
  const kicks = findHits(getJumps(toPart(mixBands(raw, 0, 7))), 'kick');
  const snares = findHits(lowJumps.map((value, i) => Math.sqrt(value * topJumps[i])), 'snare')
    .filter((snare) => tail[Math.round(snare.time / STEP)] > longTail);
  // Если ударили вместе, главным считаем малый барабан: он звучит резче
  const isAlone = (kick) => !snares.some((snare) => Math.abs(kick.time - snare.time) < 0.07);
  const beats = [...kicks.filter(isAlone), ...snares]
    .sort((a, b) => a.time - b.time);

  const mood = findMood(loud);

  // Музыкальное время: складываем скорость в каждом моменте
  const flow = new Float32Array(loud.length + 1);
  const smoothLoud = soften(loud, 0.93);
  smoothLoud.forEach((value, i) => { flow[i + 1] = flow[i] + STEP * (0.15 + 2.1 * value * mood[i]); });

  return {
    beats, mood, flow,
    drop: findDrop(loud, beats),
    spectrum: bands.map((band) => soften(band, 0.86)),
    bass: soften(toScale(bass), 0.88),
    middle: soften(toScale(middle), 0.93),
    top: soften(toScale(top), 0.78),
  };
}

function createMusic() {
  let context, speakers, recordOutput;
  let buffer = null;
  let source = null;
  let startedAt = 0;
  let data = null; // всё, что вернула analyze

  function prepare() {
    if (context) return;
    context = new AudioContext();
    speakers = context.destination;
    recordOutput = context.createMediaStreamDestination(); // сюда идёт звук для видео
  }

  async function load(file) {
    prepare();
    const newBuffer = await context.decodeAudioData(await file.arrayBuffer());
    const newData = analyze(await getSamples(newBuffer));
    stop();
    buffer = newBuffer;
    data = newData;
  }

  // from: с какой секунды трека играть
  function play(from) {
    stop();
    context.resume();
    source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(speakers);
    source.connect(recordOutput);
    startedAt = context.currentTime + 0.05; // крошечный запас, чтобы звук начался ровно
    source.start(startedAt, from);
  }

  function stop() {
    if (!source) return;
    source.stop();
    source.disconnect();
    source = null;
  }

  return {
    load, play, stop,
    remove() { stop(); buffer = null; data = null; },
    hasTrack: () => buffer !== null,
    // Браузер не включает звук, пока человек не нажмёт на страницу
    isBlocked: () => context.state !== 'running',
    unlock: () => context?.resume(),
    getPlayed: (delay) => Math.max(0, context.currentTime - startedAt - delay),
    // Наушники Bluetooth отстают: на экране ждём их, а в видео задержки нет
    getDelay: () => context.outputLatency || 0,
    getDuration: () => buffer.duration,
    getDrop: () => data.drop,
    getTracks: () => recordOutput.stream.getAudioTracks(),

    /* Биты для выбранного куска. share: какая часть самых сильных
       ударов взрывает символы, остальные дают лёгкий толчок */
    getBeats(from, length, share) {
      const part = data.beats.filter((beat) => beat.time >= from && beat.time < from + length);
      const border = share === 0 ? Infinity : getHigh(part.map((beat) => beat.rank), 1 - share);
      return part.map((beat) => ({
        time: beat.time - from,
        power: beat.power,
        kind: beat.kind,
        isBlast: beat.rank >= border, // rank не обрезан, поэтому видно самый сильный удар
      }));
    },

    /* Что происходит в музыке в эту секунду. Между двумя замерами
       берём среднее, поэтому движение плавное на любом экране */
    getState(from, moment) {
      const place = Math.max(0, (from + moment) / STEP);
      const index = Math.min(data.mood.length - 1, Math.floor(place));
      const next = Math.min(data.mood.length - 1, index + 1);
      const part = limit(place - index);
      const read = (list) => list[index] + (list[next] - list[index]) * part;
      const start = Math.min(data.flow.length - 1, Math.round(from / STEP));
      return {
        spectrum: data.spectrum.map(read),
        bass: read(data.bass),
        middle: read(data.middle),
        top: read(data.top),
        mood: read(data.mood),
        flow: read(data.flow) - data.flow[start],
      };
    },
  };
}
