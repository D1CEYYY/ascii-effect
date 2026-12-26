/* ==========================================================
   app.js: загрузка картинки и музыки, настройки, запись видео.
   Сама анимация живёт в effect.js, поиск битов в music.js
   ========================================================== */

const find = (selector) => document.querySelector(selector);
const canvas = find('[data-canvas]');
const panel = find('[data-panel]');
const stage = find('[data-stage]');
const fileInput = find('[data-file]');
const pauseButton = find('[data-pause]');
const recordButton = find('[data-record]');
const effect = createEffect(canvas);
const music = createMusic();

let time = 0;          // где мы сейчас в анимации, в секундах
let isPaused = false;
let recorder = null;   // не null, пока идёт запись

const showMessage = (text) => { find('[data-message]').textContent = text; };

/* ---------- Настройки ---------- */
function readSettings() {
  const { elements } = panel;
  const number = (name) => Number(elements[name].value);
  const track = readMusicSettings(number);
  return {
    format: elements.format.value,
    motion: elements.motion.value,
    force: number('force'),
    depth: number('depth'),
    trail: number('trail'),
    react: number('react'),
    on: Object.fromEntries(getSwitches().map((input) => [input.name, input.checked])),
    // С музыкой картинка держится столько, чтобы вышла нужная длина ролика
    hold: track ? track.length - TIME_IN - TIME_OUT - TIME_EMPTY : number('hold'),
    music: track,
    wave: number('wave'),
    flicker: number('flicker'),
    amount: number('amount') / 100, // из процентов в число от 0 до 1
    cell: number('cell'),
    accents: number('accents'),
    photo: number('photo'),
    glow: number('glow'),
    color: elements.color.value,
    invert: elements.invert.checked,
    // [...текст] делит строку на символы. Пустое поле заменяем на 0 и 1
    symbols: [...(elements.symbols.value.replace(/\s/g, '') || '01')],
  };
}

const getSwitches = () => [...panel.querySelectorAll('.switches input')];

/* Выбор эффектов помним: выключенный не вернётся после обновления страницы.
   Память браузера бывает запрещена, тогда просто работаем без неё */
const SWITCHES_KEY = 'ascii-off';
function saveSwitches() {
  try {
    localStorage.setItem(SWITCHES_KEY, getSwitches().filter((input) => !input.checked).map((input) => input.name).join(','));
  } catch { /* не страшно */ }
}
function loadSwitches() {
  try {
    const off = (localStorage.getItem(SWITCHES_KEY) || '').split(',');
    getSwitches().forEach((input) => { input.checked = !off.includes(input.name); });
  } catch { /* не страшно */ }
}

function readMusicSettings(number) {
  if (!music.hasTrack()) return null;
  const from = number('from');
  const length = Math.max(6, Math.min(number('clip'), music.getDuration() - from));
  return {
    from,
    length,
    beats: music.getBeats(from, length, number('share') / 100),
    getState: (moment) => music.getState(from, moment),
  };
}

function showValues() {
  panel.querySelectorAll('input[type="range"]').forEach((input) => {
    input.closest('.row').querySelector('output').textContent = input.value;
  });
}

panel.addEventListener('input', (event) => {
  showValues();
  saveSwitches();
  effect.setSettings(readSettings());
  if (['motion', 'from', 'clip', 'format'].includes(event.target.name)) restart(); // сразу показать с начала
  effect.draw(time);
});
panel.addEventListener('submit', (event) => event.preventDefault());

function restart() {
  isPaused = false;
  pauseButton.textContent = 'Пауза';
  playFrom(0);
}

// Картинка и музыка всегда стартуют вместе с одного места
let playedFrom = 0;
function playFrom(moment) {
  time = moment;
  playedFrom = moment;
  if (music.hasTrack()) music.play(Number(panel.elements.from.value) + moment);
}

/* ---------- Загрузка картинки ----------
   Файл остаётся на компьютере, в интернет ничего не уходит */
function openImage(url) {
  const image = new Image();
  image.crossOrigin = 'anonymous'; // без этого браузер не даст прочитать пиксели чужой картинки
  image.onload = () => {
    if (!image.width || !image.height) { image.onerror(); return; }
    showMessage('');
    panel.elements.invert.checked = hasLightBackground(image);
    effect.setImage(image, readSettings());
    restart();
  };
  image.onerror = () => showMessage(url.startsWith('http')
    ? 'Этот сайт не отдаёт картинку. Сохраните её на компьютер и перетащите файл'
    : 'Не получилось открыть файл. Подойдут PNG, JPG и WebP');
  image.src = url;
}

function openFile(file) {
  if (recorder) { showMessage('Идёт запись, подождите'); return; }
  openImage(URL.createObjectURL(file));
}

// Смотрим на края картинки: если они светлые, фон белый и цвета нужно перевернуть
function hasLightBackground(image) {
  const size = 20;
  const layer = createLayer(size, size);
  layer.fillRect(0, 0, size, size);
  layer.drawImage(image, 0, 0, size, size);
  const { data } = layer.getImageData(0, 0, size, size);
  let sum = 0;
  let count = 0;
  for (let i = 0; i < size * size; i++) {
    const x = i % size;
    const y = Math.floor(i / size);
    if (x > 0 && x < size - 1 && y > 0 && y < size - 1) continue; // это не край
    sum += (data[i * 4] + data[i * 4 + 1] + data[i * 4 + 2]) / 3;
    count += 1;
  }
  return sum / count > 170; // 0 чёрный, 255 белый
}

/* ---------- Загрузка музыки ---------- */
const musicInput = find('[data-music-file]');
const musicName = find('[data-music-name]');

async function openMusic(file) {
  if (recorder) { showMessage('Идёт запись, подождите'); return; }
  showMessage('');
  musicName.textContent = 'Слушаю трек, разбираю звук…';
  try {
    await music.load(file);
  } catch {
    showMessage('Не получилось открыть музыку. Подойдут MP3, WAV и M4A');
    showMusic(music.hasTrack() ? musicName.title : '');
    return;
  }

  // Сборка идёт до дропа: первый большой взрыв попадает в готовую картинку
  const { from, clip } = panel.elements;
  const end = Math.max(0, music.getDuration() - 6);
  from.max = end.toFixed(1);
  from.value = Math.min(end, Math.max(0, music.getDrop() - TIME_IN - 0.4)).toFixed(1);
  clip.max = Math.max(6, Math.min(60, Math.floor(music.getDuration())));

  showMusic(file.name);
  setTimeout(() => {
    if (music.hasTrack() && music.isBlocked()) showMessage('Нажмите в любом месте страницы, чтобы включить звук');
  }, 500);
  if (music.getBeats(0, Infinity, 1).length === 0) showMessage('В этом треке нет чётких ударов, взрывов не будет');
}

function showMusic(name) {
  const isOn = name !== '';
  musicName.textContent = isOn ? `♪ ${name}` : '+ Добавить музыку';
  musicName.title = name;
  find('[data-music-remove]').hidden = !isOn;
  find('[data-with-music]').hidden = !isOn;
  find('[data-without-music]').hidden = isOn;
  showValues();
  effect.setSettings(readSettings());
  restart();
}

musicInput.addEventListener('change', () => {
  if (musicInput.files[0]) openMusic(musicInput.files[0]);
  musicInput.value = '';
});
find('[data-music-remove]').addEventListener('click', () => {
  music.remove();
  showMusic('');
});
// Любое нажатие разрешает браузеру включить звук
document.addEventListener('pointerdown', () => {
  if (!music.hasTrack() || !music.isBlocked()) return;
  music.unlock();
  showMessage('');
});

const isMusic = (file) => file.type.startsWith('audio/') || /\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(file.name);

fileInput.addEventListener('change', () => {
  if (fileInput.files[0]) openFile(fileInput.files[0]);
  fileInput.value = ''; // чтобы тот же файл можно было выбрать ещё раз
});

// Перетаскивание. Без preventDefault браузер просто откроет файл
document.addEventListener('dragover', (event) => {
  event.preventDefault();
  stage.classList.add('stage--over');
});
document.addEventListener('dragleave', (event) => {
  if (!event.relatedTarget) stage.classList.remove('stage--over');
});
document.addEventListener('drop', (event) => {
  event.preventDefault();
  stage.classList.remove('stage--over');
  openTransfer(event.dataTransfer);
});
document.addEventListener('paste', (event) => {
  if (event.target.matches('input[type="text"]')) return; // вставка в поле символов
  openTransfer(event.clipboardData);
});

// Из папки приходит файл, а с другого сайта кусочек HTML со ссылкой на картинку
function openTransfer(data) {
  const files = [...data.files];
  if (files.length > 0) {
    const track = files.find(isMusic);
    const picture = files.find((file) => !isMusic(file));
    if (picture) openFile(picture);
    if (track) openMusic(track);
    return;
  }

  const page = new DOMParser().parseFromString(data.getData('text/html'), 'text/html');
  const url = page.querySelector('img')?.src || '';
  if (/^(https?:|data:image)/.test(url) && !recorder) openImage(url);
  else showMessage('Здесь нет картинки. Перетащите файл PNG, JPG или WebP из папки');
}

/* ---------- Кнопки ---------- */
find('[data-restart]').addEventListener('click', restart);

pauseButton.addEventListener('click', () => {
  isPaused = !isPaused;
  if (isPaused) music.stop();
  else playFrom(time);
  pauseButton.textContent = isPaused ? 'Продолжить' : 'Пауза';
});

find('[data-save]').addEventListener('click', () => {
  canvas.toBlob((blob) => download(blob, 'ascii-frame.png'));
});

function download(blob, name) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
}

/* ---------- Запись видео: ровно один круг анимации ----------
   MP4 открывается в Premiere Pro. Если браузер его не умеет, будет WebM */
const VIDEO_TYPES = ['video/mp4;codecs=avc1.640033', 'video/mp4;codecs=avc1.42E033', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
// mp4a это звук AAC, его понимает Premiere Pro
const VIDEO_TYPES_WITH_SOUND = ['video/mp4;codecs=avc1.640033,mp4a.40.2', 'video/mp4;codecs=avc1.42E033,mp4a.40.2', 'video/webm;codecs=vp9,opus', 'video/webm'];

recordButton.addEventListener('click', () => {
  const types = music.hasTrack() ? VIDEO_TYPES_WITH_SOUND : VIDEO_TYPES;
  const type = window.MediaRecorder && types.find((item) => MediaRecorder.isTypeSupported(item));
  if (!type) { showMessage('Этот браузер не умеет записывать видео. Откройте страницу в Chrome'); return; }

  const parts = [];
  const stream = canvas.captureStream(60);
  if (music.hasTrack()) music.getTracks().forEach((track) => stream.addTrack(track));
  recorder = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 20_000_000, audioBitsPerSecond: 256_000 });
  recorder.ondataavailable = (event) => { if (event.data.size > 0) parts.push(event.data); };
  recorder.onerror = () => showMessage('Запись не получилась. Попробуйте ещё раз');
  recorder.onstop = () => {
    recorder = null;
    lockPanel(false);
    recordButton.textContent = 'Записать видео';
    if (parts.length === 0) { showMessage('Запись не получилась. Попробуйте ещё раз'); return; }
    const isMp4 = type.startsWith('video/mp4');
    download(new Blob(parts, { type }), isMp4 ? 'ascii-animation.mp4' : 'ascii-animation.webm');
    showMessage(isMp4 ? '' : 'Сохранено в WebM. Для Premiere Pro переделайте файл в MP4');
  };

  lockPanel(true);
  recorder.start();
  restart();
  effect.draw(0);
});

// Во время записи ничего не трогаем, иначе это попадёт в ролик
function lockPanel(isLocked) {
  [...panel.elements].forEach((element) => { element.disabled = isLocked; });
}

/* ---------- Часы анимации ----------
   Браузер зовёт tick перед каждым обновлением экрана.
   Прибавляем реально прошедшее время, поэтому скорость
   одинаковая на быстром и на медленном компьютере */
let lastTick = performance.now();

function tick(now) {
  requestAnimationFrame(tick);
  const passed = Math.min((now - lastTick) / 1000, 0.1); // после другой вкладки не прыгаем
  lastTick = now;
  if (isPaused) return;

  // С музыкой главные часы это звук: так картинка никогда не отстанет от бита
  if (music.hasTrack() && !music.isBlocked()) time = playedFrom + music.getPlayed(recorder ? 0 : music.getDelay());
  else time += passed;

  const duration = effect.getDuration();
  if (time >= duration) {
    if (recorder?.state === 'recording') recorder.stop();
    playFrom(0);
  }
  if (recorder) recordButton.textContent = `Запись ${Math.round(time / duration * 100)}%`;
  effect.draw(time);
}

/* ---------- Пример на старте: планета с кольцом ----------
   Чтобы сразу было видно, что программа работает */
function drawExample() {
  const layer = createLayer(800, 800);
  layer.fillRect(0, 0, 800, 800);
  const ball = layer.createRadialGradient(310, 290, 20, 400, 400, 230);
  ball.addColorStop(0, '#fff');
  ball.addColorStop(0.6, '#999');
  ball.addColorStop(1, '#333');
  layer.strokeStyle = '#ddd';
  layer.lineWidth = 26;
  const ring = (from, to) => { layer.beginPath(); layer.ellipse(400, 400, 360, 90, -0.35, from, to); layer.stroke(); };
  ring(Math.PI, Math.PI * 2);       // дальняя половина кольца
  layer.fillStyle = ball;
  layer.beginPath();
  layer.arc(400, 400, 220, 0, Math.PI * 2);
  layer.fill();
  ring(0, Math.PI);                 // ближняя половина поверх
  return layer.canvas;
}

loadSwitches();
showValues();
effect.setImage(drawExample(), readSettings());
showMessage('');
requestAnimationFrame(tick);
