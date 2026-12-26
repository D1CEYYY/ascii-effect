/* ==========================================================
   effect.js: ASCII-анимация в 3D на видеокарте (WebGL).

   Один кадр собирается так:
     1. фото с рельефом (светлое ближе к камере, тёмное дальше)
     2. тысячи символов в объёме, рядом летает пыль
     3. шлейфы за движением
     4. свечение
     5. финал: сдвиг цветов на ударе, туман, зерно

   Сами формулы движения и цвета лежат в shaders.js
   ========================================================== */

const DARK = 0.07;        // темнее этого символов нет: это фон
const DUST = 900;         // сколько символов летает вокруг

// Длина частей в секундах
const TIME_IN = 2.6;
const TIME_OUT = 1.8;
const TIME_EMPTY = 0.3;
const FLY = 1.5;          // такое же число стоит в shaders.js

const FRAMES = { reels: [1080, 1920], post: [1080, 1350], square: [1080, 1080], wide: [1920, 1080] };
const MOTIONS = ['rain', 'vortex', 'burst', 'wind'];

const limit = (value) => Math.min(1, Math.max(0, value));

// «Случайное» число от 0 до 1, но для одного n всегда одинаковое
function noise(n) {
  const value = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return value - Math.floor(value);
}

// Невидимый холст
function createLayer(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas.getContext('2d', { willReadFrequently: true });
}

function createEffect(canvas) {
  // preserveDrawingBuffer нужен, чтобы сохранять кадр в PNG
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
  if (!gl) throw new Error('Браузер не поддерживает WebGL 2');
  const canGlow = gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float');

  let image, original, settings;
  let width = 0, height = 0;
  let grid, photoSize, relief;
  let glyphCount = 0;
  let builtFor = '';
  let buffers = null;          // холсты для шлейфа и свечения
  let lastTime = 0;

  /* ==================== Помощники WebGL ==================== */
  function createProgram(vertex, fragment) {
    const program = gl.createProgram();
    [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]].forEach(([type, code]) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, code);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
    });
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));

    const places = {};
    const place = (name) => places[name] ??= gl.getUniformLocation(program, name);
    return {
      program,
      use: () => gl.useProgram(program),
      attribute: (name) => gl.getAttribLocation(program, name),
      // Число или список чисел: сами выбираем нужную функцию
      set(name, ...values) { gl[`uniform${values.length}f`](place(name), ...values); },
      setNumbers: (name, list) => gl.uniform1fv(place(name), list),
      setList: (name, list) => gl.uniform4fv(place(name), list),
      texture(name, texture, slot) {
        gl.activeTexture(gl.TEXTURE0 + slot);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.uniform1i(place(name), slot);
      },
    };
  }

  function createTexture(source, hasCopies) {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    if (hasCopies) gl.generateMipmap(gl.TEXTURE_2D);
    setFilter(hasCopies ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    return texture;
  }
  function setFilter(small) {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, small);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  // Холст внутри видеокарты: рисуем в него, потом используем как картинку
  function createBuffer(w, h) {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    if (canGlow) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    setFilter(gl.LINEAR);
    const frame = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    return { texture, frame, w, h };
  }
  function removeBuffer(buffer) {
    gl.deleteTexture(buffer.texture);
    gl.deleteFramebuffer(buffer.frame);
  }

  const programs = {
    glyph: createProgram(GLYPH_VERTEX, GLYPH_FRAGMENT),
    photo: createProgram(PHOTO_VERTEX, PHOTO_FRAGMENT),
    trail: createProgram(SCREEN_VERTEX, TRAIL_FRAGMENT),
    down: createProgram(SCREEN_VERTEX, DOWN_FRAGMENT),
    final: createProgram(SCREEN_VERTEX, FINAL_FRAGMENT),
  };

  /* Форма из точек. attributes: [имя, сколько чисел, общее ли для всего символа] */
  function createShape(program, parts) {
    const shape = gl.createVertexArray();
    gl.bindVertexArray(shape);
    const data = parts.map(([name, size, isPerGlyph, list]) => {
      const buffer = gl.createBuffer();
      const place = program.attribute(name);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(list), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(place);
      gl.vertexAttribPointer(place, size, gl.FLOAT, false, 0, 0);
      if (isPerGlyph) gl.vertexAttribDivisor(place, 1); // одно значение на весь символ
      return buffer;
    });
    return { shape, remove() { data.forEach((item) => gl.deleteBuffer(item)); gl.deleteVertexArray(shape); } };
  }

  const FULL = [0, 0, 1, 0, 0, 1, 1, 1];
  const screens = {};
  ['trail', 'down', 'final'].forEach((name) => { screens[name] = createShape(programs[name], [['aPoint', 2, false, FULL]]); });

  // Сетка для фото: 60 на 100 клеток, чтобы его можно было гнуть
  const mesh = [];
  for (let y = 0; y < 100; y++) {
    for (let x = 0; x < 60; x++) {
      const [a, b, c, d] = [x / 60, y / 100, (x + 1) / 60, (y + 1) / 100];
      mesh.push(a, b, c, b, a, d, a, d, c, b, c, d);
    }
  }
  const photoShape = createShape(programs.photo, [['aPoint', 2, false, mesh]]);

  /* ==================== Подготовка картинки ==================== */
  let glyphShape = null;
  const textures = {};

  function replaceTexture(name, source, hasCopies) {
    if (textures[name]) gl.deleteTexture(textures[name]);
    textures[name] = createTexture(source, hasCopies);
  }

  function rebuild() {
    // Пересобираем только если поменялось важное, остальное меняется на лету
    const accents = getAccents();
    const { format, cell, amount, invert, symbols, depth, motion } = settings;
    const key = JSON.stringify([format, cell, accents, amount, invert, symbols, depth, motion]);
    if (key === builtFor) return;
    builtFor = key;

    [width, height] = FRAMES[format] || FRAMES.reels;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      createBuffers();
    }

    image = cutEmptyEdges(original);

    // Вокруг картинки оставляем место, чтобы было куда разлетаться
    const scale = Math.min(width * 0.98 / image.width, height * 0.82 / image.height);
    photoSize = [image.width * scale, image.height * scale];

    const gray = prepareGray();
    replaceTexture('photo', gray.canvas);
    relief = prepareRelief(gray);
    replaceTexture('relief', relief.canvas);
    prepareAtlas();
    createGlyphs(gray);
  }

  /* Отрезаем пустые чёрные края, чтобы объект заполнил кадр */
  function cutEmptyEdges(source) {
    const scale = Math.min(1, 1600 / Math.max(source.width, source.height));
    const full = createLayer(source.width * scale, source.height * scale);
    const { width: w, height: h } = full.canvas;
    full.fillStyle = settings.invert ? '#fff' : '#000'; // прозрачное считаем фоном
    full.fillRect(0, 0, w, h);
    full.drawImage(source, 0, 0, w, h);

    const { data } = full.getImageData(0, 0, w, h);
    const inRow = new Uint32Array(h);
    const inColumn = new Uint32Array(w);
    for (let i = 0; i < w * h; i++) {
      const value = (data[i * 4] + data[i * 4 + 1] + data[i * 4 + 2]) / 3;
      if ((settings.invert ? 255 - value : value) < 40) continue;
      inRow[Math.floor(i / w)] += 1;
      inColumn[i % w] += 1;
    }
    // Пара случайных точек не считается: нужна хотя бы половина процента
    const isFull = (size) => (count) => count > size * 0.005;
    const top = inRow.findIndex(isFull(w));
    const left = inColumn.findIndex(isFull(h));
    if (top < 0 || left < 0) return full.canvas; // картинка целиком тёмная
    const bottom = inRow.findLastIndex(isFull(w));
    const right = inColumn.findLastIndex(isFull(h));

    const space = Math.max(right - left, bottom - top) * 0.07; // поля вокруг объекта
    const x = Math.max(0, left - space);
    const y = Math.max(0, top - space);
    const result = createLayer(Math.min(w, right + space) - x, Math.min(h, bottom + space) - y);
    result.drawImage(full.canvas, -x, -y);
    return result.canvas;
  }

  /* Чёрно-белая копия с хорошим контрастом и мягкими краями */
  function prepareGray() {
    const scale = Math.min(1, 1080 / Math.max(...photoSize));
    const w = photoSize[0] * scale;
    const h = photoSize[1] * scale;
    const layer = createLayer(w, h);
    layer.fillRect(0, 0, w, h);
    layer.filter = `grayscale(1) ${settings.invert ? 'invert(1)' : ''}`;
    layer.drawImage(image, 0, 0, w, h);
    layer.filter = 'none';

    const pixels = layer.getImageData(0, 0, layer.canvas.width, layer.canvas.height);
    const { data } = pixels;

    // Самые светлые 1% точек делаем белыми: тёмные фото тоже станут яркими
    const counts = new Uint32Array(256);
    for (let i = 0; i < data.length; i += 4) counts[data[i]] += 1;
    let white = 255;
    for (let sum = 0; white > 60 && sum + counts[white] < data.length / 400; white--) sum += counts[white];

    for (let i = 0, n = 0; i < data.length; i += 4, n++) {
      const x = n % pixels.width;
      const y = Math.floor(n / pixels.width);
      const toEdge = Math.min(x, y, pixels.width - 1 - x, pixels.height - 1 - y) / (Math.min(pixels.width, pixels.height) * 0.05);
      const value = Math.min(255, data[i] / white * 255) * limit(toEdge);
      data[i] = data[i + 1] = data[i + 2] = value;
    }

    // Чёткость: усиливаем разницу с размытой копией, складки и перья станут виднее
    layer.putImageData(pixels, 0, 0);
    const soft = createLayer(w, h);
    soft.filter = `blur(${Math.max(w, h) * 0.02}px)`;
    soft.drawImage(layer.canvas, 0, 0);
    const blurred = soft.getImageData(0, 0, pixels.width, pixels.height).data;
    for (let i = 0; i < data.length; i += 4) {
      const value = data[i] < 8 ? data[i] : data[i] * 0.92 + (data[i] - blurred[i]) * 1.1;
      data[i] = data[i + 1] = data[i + 2] = value; // выход за 0 и 255 браузер обрежет сам
    }
    layer.putImageData(pixels, 0, 0);
    return layer;
  }

  /* Рельеф: сильно размытая яркость. Без размытия поверхность была бы колючей */
  function prepareRelief(gray) {
    const layer = createLayer(96, 96 * photoSize[1] / photoSize[0]);
    layer.filter = 'blur(2.5px)';
    layer.drawImage(gray.canvas, 0, 0, layer.canvas.width, layer.canvas.height);
    layer.filter = 'none';
    return layer;
  }

  // Все символы в ряд: видеокарта будет брать отсюда нужный
  function prepareAtlas() {
    const size = 64;
    const { symbols } = settings;
    const atlas = createLayer(size * symbols.length, size);
    atlas.fillRect(0, 0, atlas.canvas.width, size);
    atlas.fillStyle = '#fff';
    atlas.font = `700 ${size * 0.86}px Consolas, Menlo, monospace`;
    atlas.textAlign = 'center';
    atlas.textBaseline = 'middle';
    // Картинки в WebGL перевёрнуты, поэтому рисуем символы вверх ногами
    atlas.scale(1, -1);
    symbols.forEach((symbol, i) => atlas.fillText(symbol, (i + 0.5) * size, -size / 2, size * 0.9));
    replaceTexture('atlas', atlas.canvas, true);
  }

  /* Приём ASCII: сжимаем фото так, чтобы клетка сетки стала одним
     пикселем. Браузер сам посчитает среднюю яркость клетки */
  function createGlyphs(gray) {
    const [w, h] = photoSize;
    const columns = Math.max(1, Math.round(w / settings.cell));
    const rows = Math.max(1, Math.round(h / settings.cell));
    grid = [columns, rows];

    const small = createLayer(columns, rows);
    small.imageSmoothingQuality = 'high';
    small.drawImage(gray.canvas, 0, 0, columns, rows);
    const lights = small.getImageData(0, 0, columns, rows).data;

    const { width: rw, height: rh } = relief.canvas;
    const heights = relief.getImageData(0, 0, rw, rh).data;

    const rise = (column, row) => heights[(Math.min(rh - 1, Math.max(0, row)) * rw + Math.min(rw - 1, Math.max(0, column))) * 4] / 255;

    const home = [], seed = [], info = [], slope = [];
    const add = (x, y, z, light, kind, delay, n, tilt = [0, 0]) => {
      slope.push(...tilt);
      home.push(x, y, z);
      seed.push(noise(n), noise(n + 0.31), noise(n + 0.57), noise(n + 0.83));
      info.push(light, kind, delay);
    };

    for (let index = 0; index < columns * rows; index++) {
      const light = lights[index * 4] / 255;
      if (light < DARK) continue;
      const u = (index % columns + 0.5) / columns;
      const v = (Math.floor(index / columns) + 0.5) / rows;
      const rc = Math.floor(u * rw);
      const rr = Math.floor(v * rh);
      const z = (rise(rc, rr) - 0.4) * getDepth();
      // Наклон: насколько соседние точки рельефа выше или ниже
      const tilt = [(rise(rc + 2, rr) - rise(rc - 2, rr)) * 3.5, (rise(rc, rr - 2) - rise(rc, rr + 2)) * 3.5];
      const x = (u - 0.5) * w;
      const y = (0.5 - v) * h;
      const delay = (0.4 * noise(index + 0.9) + 0.6 * getOrder(u, v)) * (TIME_IN - FLY);

      if (noise(index + 0.37) < settings.amount) add(x, y, z, light, 0, delay, index, tilt);
      if (noise(index + 0.61) < getAccents() * 0.05) add(x, y, z + settings.cell, light, 1, delay + 1, index + 0.5, tilt);
    }

    // Пыль: символы в воздухе впереди и позади картинки
    for (let i = 0; i < DUST; i++) {
      add((noise(i + 5000) - 0.5) * width * 1.9, (noise(i + 6000) - 0.5) * height * 1.6, (noise(i + 7000) - 0.65) * height * 1.2, 0.5, 2, 0, i + 8000);
    }

    glyphShape?.remove();
    glyphShape = createShape(programs.glyph, [
      ['aCorner', 2, false, [-0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5]],
      ['aHome', 3, true, home], ['aSeed', 4, true, seed], ['aInfo', 3, true, info], ['aSlope', 2, true, slope],
    ]);
    glyphCount = info.length / 3;
  }

  const getAccents = () => (settings.on.signs ? settings.accents : 0);
  const getDepth = () => settings.depth * width * 0.42;

  // Кто вылетает первым, от 0 до 1
  function getOrder(x, y) {
    if (settings.motion === 'rain') return 1 - y;
    if (settings.motion === 'wind') return 1 - x;
    return limit(Math.hypot(x - 0.5, y - 0.5) * 1.4);
  }

  function createBuffers() {
    if (buffers) [buffers.scene, buffers.now, buffers.before, ...buffers.glow].forEach(removeBuffer);
    buffers = { scene: createBuffer(width, height), now: createBuffer(width, height), before: createBuffer(width, height), glow: [] };
    // Пять холстов, каждый вдвое меньше: из них складывается свечение
    for (let i = 1; i <= 5; i++) buffers.glow.push(createBuffer(Math.ceil(width / 2 ** i), Math.ceil(height / 2 ** i)));
  }

  /* ==================== Взрывы ==================== */
  const getOutStart = () => TIME_IN + settings.hold;

  // Без музыки взрывы идут сами, раз в 1,8 секунды
  function getBeats() {
    if (settings.music) return settings.music.beats;
    const beats = [];
    for (let time = TIME_IN + 0.9; time < getOutStart() - 0.6; time += 1.8) beats.push({ time, power: 0.8, isBlast: true });
    return beats;
  }

  /* Состояние музыки сейчас. Без музыки всё спокойно и ровно.
     Ползунок «Реакция на музыку» усиливает или ослабляет движение */
  const SILENCE = { spectrum: new Array(32).fill(0), bass: 0, middle: 0, top: 0, mood: 1 };

  function readMusic(time) {
    if (!settings.music) return { ...SILENCE, flow: time };
    const state = settings.music.getState(time);
    const { react } = settings;
    return {
      spectrum: state.spectrum.map((value) => value * react),
      bass: state.bass * react,
      middle: state.middle * react,
      top: Math.min(1.4, state.top * react),
      mood: 1 - (1 - state.mood) * Math.min(1, react),
      flow: state.flow,
    };
  }

  /* Барабаны выбирают взрыв: бочка бьёт волной и в камеру,
     малый барабан режет и скручивает. Числа: виды из shaders.js */
  const KICK_BLASTS = [0, 3];
  const SNARE_BLASTS = [2, 1];
  const BLAST_NAMES = ['blastWave', 'blastTwist', 'blastSlice', 'blastCamera'];

  function getKind(beat, number) {
    const isOn = (kind) => settings.on[BLAST_NAMES[kind]];
    const all = [0, 1, 2, 3].filter(isOn);
    if (all.length === 0) return -1;            // все взрывы выключены

    const own = { kick: KICK_BLASTS, snare: SNARE_BLASTS }[beat.kind];
    if (!own) return all[(number - 1) % all.length];
    const allowed = own.filter(isOn);
    const list = allowed.length > 0 ? allowed : all; // у барабана выключено всё: берём чужой взрыв
    return list[Math.floor(number / 4) % list.length]; // меняем раз в несколько ударов
  }

  function readBeats(time) {
    const force = settings.force * 1.25;
    const list = new Float32Array(MAX_BLASTS * 4);
    let pulse = 0;
    let count = 0;
    let number = 0; // номер взрыва: от него зависит вид

    getBeats().forEach((beat) => {
      const age = time - beat.time;
      if (beat.isBlast) number += 1;
      if (age < 0 || age > 1.3) return;
      pulse = Math.max(pulse, Math.exp(-age * 7) * beat.power * (beat.isBlast ? 1 : 0.35) * force);
      // Пока картинка собирается, взрывать рано
      const isReady = beat.time > TIME_IN - 0.5 && beat.time < getOutStart();
      const kind = getKind(beat, number);
      if (!beat.isBlast || !isReady || kind < 0 || count === MAX_BLASTS) return;
      list.set([age, (0.45 + 0.55 * beat.power) * force, kind, noise(number)], count * 4);
      count += 1;
    });

    return { list, pulse };
  }

  /* ==================== Один кадр ==================== */
  function draw(time) {
    if (gl.isContextLost()) return;
    const beats = readBeats(time);
    const sound = readMusic(time);
    const color = [1, 3, 5].map((i) => parseInt(settings.color.slice(i, i + 2), 16) / 255);

    // Камера плывёт вокруг объекта со скоростью музыки, на ударе бьёт вперёд
    const move = sound.flow;
    const shake = settings.on.shake ? beats.pulse : 0;
    const calm = 1 - Math.exp(-time * 0.8);
    const turnX = Math.sin(move * 0.55 - 0.6) * 0.38 * calm + (1 - calm) * 0.5 + Math.sin(time * 47) * shake * 0.012;
    const turnY = Math.sin(move * 0.41 + 1) * 0.13 + Math.cos(time * 53) * shake * 0.012;
    const zoom = 0.88 + 0.07 * sound.mood + 0.04 * Math.sin(move * 0.3) + shake * 0.09;

    const setCommon = (program) => {
      program.use();
      program.set('uFrame', width, height);
      program.set('uTime', time);
      program.set('uOut', getOutStart());
      program.set('uWave', settings.wave);
      program.set('uObject', ...photoSize);
      program.set('uFlow', sound.flow);
      program.set('uBands', sound.bass, sound.middle, sound.top, settings.on.cloud ? sound.mood : 1);
      program.set('uStretch', settings.on.stretch ? 1 : 0);
      program.setNumbers('uSpectrum', sound.spectrum);
      program.set('uTurn', turnX, turnY);
      program.set('uZoom', zoom);
      program.set('uColor', ...color);
      program.setList('uBlasts', beats.list);
    };

    /* 1 и 2. Фото и символы. Яркость складывается, как у света */
    startDrawing(buffers.scene);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);

    setCommon(programs.photo);
    programs.photo.set('uSize', ...photoSize);
    programs.photo.set('uDepth', getDepth());
    programs.photo.set('uBright', settings.photo);
    programs.photo.set('uGrid', ...grid);
    programs.photo.texture('uPhoto', textures.photo, 0);
    programs.photo.texture('uRelief', textures.relief, 1);
    gl.bindVertexArray(photoShape.shape);
    gl.drawArrays(gl.TRIANGLES, 0, mesh.length / 2);

    setCommon(programs.glyph);
    programs.glyph.set('uCell', settings.cell * 1.05);
    programs.glyph.set('uCount', settings.symbols.length);
    programs.glyph.set('uFlicker', settings.flicker);
    programs.glyph.set('uMotion', MOTIONS.indexOf(settings.motion));
    programs.glyph.texture('uAtlas', textures.atlas, 0);
    gl.bindVertexArray(glyphShape.shape);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, glyphCount);
    gl.disable(gl.BLEND);

    /* 3. Шлейф. Если время прыгнуло (перемотка, новый круг), старый кадр забываем */
    const passed = time - lastTime;
    lastTime = time;
    const keep = passed >= 0 && passed < 0.25 ? settings.trail ** (passed * 14 + 0.0001) * (settings.trail > 0 ? 1 : 0) : 0;
    drawScreen('trail', buffers.now, (program) => {
      program.texture('uNew', buffers.scene.texture, 0);
      program.texture('uOld', buffers.before.texture, 1);
      program.set('uKeep', keep);
    });

    /* 4. Свечение: уменьшаем и размываем пять раз */
    let from = buffers.now;
    buffers.glow.forEach((buffer, i) => {
      drawScreen('down', buffer, (program) => {
        program.texture('uNew', from.texture, 0);
        program.set('uPixel', 1.5 / from.w, 1.5 / from.h);
        program.set('uCut', i === 0 ? 0.35 : 0); // светится только яркое
      });
      from = buffer;
    });

    /* 5. Финал на экран */
    drawScreen('final', null, (program) => {
      program.texture('uNew', buffers.now.texture, 0);
      buffers.glow.forEach((buffer, i) => program.texture(`uBloom${i}`, buffer.texture, i + 1));
      program.set('uFrame', width, height);
      program.set('uGlow', settings.glow * (0.55 + 0.45 * sound.mood + 0.5 * sound.bass)); // громче: светится сильнее
      program.set('uPulse', beats.pulse);
      program.set('uShift', shake);
      program.set('uBass', sound.bass);
      program.set('uTime', time);
      program.set('uAlive', limit(time / 0.8) * limit((getDuration() - time) / 0.8));
      program.set('uColor', ...color);
    });

    [buffers.now, buffers.before] = [buffers.before, buffers.now];
  }

  function startDrawing(buffer) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, buffer ? buffer.frame : null);
    gl.viewport(0, 0, buffer ? buffer.w : width, buffer ? buffer.h : height);
  }
  function drawScreen(name, target, setup) {
    startDrawing(target);
    programs[name].use();
    setup(programs[name]);
    gl.bindVertexArray(screens[name].shape);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  const getDuration = () => getOutStart() + TIME_OUT + TIME_EMPTY;

  return {
    setImage(newImage, newSettings) { original = newImage; settings = newSettings; builtFor = ''; rebuild(); },
    setSettings(newSettings) { settings = newSettings; rebuild(); },
    draw,
    getDuration,
  };
}
