// yt-dlp 인자 만들기와 출력 해석(PC 서버와 안드로이드 앱이 함께 씀). 실행은 호출하는 쪽이 한다.

let seq = 0;
export function newId(prefix) {
  seq = (seq + 1) % 1e6;
  return `${prefix}${Date.now().toString(36)}${seq.toString(36)}`;
}

// 쿠키(로그인)가 있어야 받을 수 있는 영상이라는 yt-dlp 오류
const LOGIN_REQUIRED = /^ERROR:.*(Sign in to confirm|--cookies-from-browser or --cookies|members[- ]only|join this channel)/im;
export const loginRequired = (stderr) => LOGIN_REQUIRED.test(String(stderr || ''));

// yt-dlp 오류 출력에서 사람이 읽을 한 줄을 고른다.
export function errorLine(stderr) {
  const lines = String(stderr || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const err = lines.filter((l) => l.startsWith('ERROR:'));
  // yt-dlp 안내 대신 우리 앱의 로그인 방법을 알려 준다
  if (loginRequired(stderr)) {
    return '로그인이 필요한 영상입니다(성인 인증·멤버십 등). 설정의 [로그인용 브라우저 열기]로 YouTube(Google)에 로그인한 뒤 그 창을 닫고 다시 분석하세요.';
  }
  return (err.length ? err[err.length - 1] : lines[lines.length - 1] || '알 수 없는 오류').replace(/^ERROR:\s*/, '').slice(0, 400);
}

// access: { referer, userAgent, cookiesFile, cookiesBrowser, headers: {name: value} }
export function accessArgs(access = {}) {
  const args = [];
  if (access.referer) args.push('--referer', access.referer);
  if (access.userAgent) args.push('--user-agent', access.userAgent);
  if (access.cookiesFile) args.push('--cookies', access.cookiesFile);
  else if (access.cookiesBrowser) args.push('--cookies-from-browser', access.cookiesBrowser);
  for (const [k, v] of Object.entries(access.headers || {})) args.push('--add-headers', `${k}:${v}`);
  return args;
}

function normalizeFormat(f) {
  const hasV = f.vcodec && f.vcodec !== 'none';
  const hasA = f.acodec && f.acodec !== 'none';
  // 확실히 영상/음성을 알 수 없는 형식(직접 mp4 등)은 영상+음성으로 취급
  const kind = hasV && !hasA && f.acodec === 'none' ? 'video' : !hasV && f.vcodec === 'none' && hasA ? 'audio' : 'av';
  const res = f.height ? `${f.height}p${f.fps && f.fps > 30 ? Math.round(f.fps) : ''}` : kind === 'audio' ? '음성' : (f.format_note || f.resolution || '');
  const codec = [hasV ? f.vcodec.split('.')[0] : null, hasA ? f.acodec.split('.')[0] : null].filter(Boolean).join('+');
  return {
    id: String(f.format_id),
    label: [res, f.ext, codec && `(${codec})`, kind === 'video' ? '영상만' : ''].filter(Boolean).join(' '),
    ext: f.ext || '',
    height: f.height || null,
    fps: f.fps || null,
    vcodec: hasV ? f.vcodec : null,
    acodec: hasA ? f.acodec : null,
    filesize: f.filesize || f.filesize_approx || null,
    tbr: f.tbr ? Math.round(f.tbr) : null,
    kind,
    drm: !!f.has_drm,
  };
}

function toItem(info, stage, fallbackUrl) {
  const raw = (info.formats || []).filter((f) => !/^sb\d|storyboard/i.test(String(f.format_id) + (f.format_note || '')) && f.protocol !== 'mhtml');
  const formats = raw.map(normalizeFormat);
  const drm = formats.length > 0 && formats.every((f) => f.drm);
  const usable = formats.filter((f) => !f.drm).map(({ drm: _d, ...rest }) => rest);
  usable.sort((a, b) => (b.height || 0) - (a.height || 0) || (b.tbr || 0) - (a.tbr || 0));
  return {
    id: newId('i'),
    title: info.title || info.id || '제목 없음',
    url: info.webpage_url || info.original_url || info.url || fallbackUrl,
    thumbnail: info.thumbnail || null,
    duration: info.duration || null,
    extractor: info.extractor_key || info.extractor || 'unknown',
    stage,
    drm,
    formats: usable,
  };
}

export const PLAYLIST_LIMIT = 300;
// yt-dlp는 PYTHONIOENCODING을 무시하고 윈도우 기본 인코딩(CP949)으로 출력해 한글 경로·오류가 깨진다. 출력 인코딩을 직접 정한다
const ENCODING = ['--encoding', 'utf-8'];
export function extractArgs({ access, pluginArgs = [] }) {
  return ['-J', '--flat-playlist', '--no-warnings', '--no-progress', ...ENCODING, '--playlist-end', String(PLAYLIST_LIMIT), ...pluginArgs, ...accessArgs(access), '--'];
}

// yt-dlp -J 실행 결과 → 성공: { ok: true, items, title }, 실패: { ok: false, error, unsupported }
export function parseExtract({ code, stdout, stderr }, { stage, url }) {
  if (code !== 0 || !String(stdout || '').trim()) {
    return { ok: false, error: errorLine(stderr), unsupported: /Unsupported URL|No video formats found|Unable to extract/i.test(stderr || ''), loginRequired: loginRequired(stderr) };
  }
  let info;
  try { info = JSON.parse(stdout); } catch { return { ok: false, error: 'yt-dlp 출력 해석 실패' }; }
  if (info._type === 'playlist' || Array.isArray(info.entries)) {
    const items = (info.entries || []).filter(Boolean).map((e) => ({
      id: newId('i'),
      title: e.title || e.id || e.url,
      url: e.webpage_url || e.url,
      thumbnail: e.thumbnails?.[e.thumbnails.length - 1]?.url || e.thumbnail || null,
      duration: e.duration || null,
      extractor: e.ie_key || info.extractor_key || 'playlist',
      stage,
      drm: false,
      formats: [],
      playlist: info.title || null,
    }));
    if (!items.length) return { ok: false, error: '재생목록이 비어 있습니다' };
    // 전체 개수를 알면 그것으로, 모르면 상한에 닿았는지로 잘림을 판단한다
    const total = Number(info.playlist_count) || null;
    return { ok: true, items, title: info.title, truncated: total ? total > items.length : items.length >= PLAYLIST_LIMIT, total };
  }
  const item = toItem(info, stage, url);
  if (!item.formats.length && !item.drm && !info.url) return { ok: false, error: '내려받을 수 있는 형식을 찾지 못했습니다' };
  return { ok: true, items: [item], title: item.title };
}

// format: 'best' | 'audio' | format id ; height: 화질 상한 ; kind: 선택한 형식의 kind
export function formatArgs({ format, height, kind }) {
  if (format === 'audio') return ['-f', 'ba/b', '-x', '--audio-format', 'mp3', '--audio-quality', '0'];
  if (format === 'best' || !format) {
    // 해상도·fps가 같으면 h264/m4a(mp4로 합치기 쉬움)를 우선
    return ['-f', 'bv*+ba/b', '-S', `${height ? `res:${height}` : 'res'},fps,vcodec:h264,acodec:m4a`, '--merge-output-format', 'mp4/mkv'];
  }
  if (kind === 'video') return ['-f', `${format}+ba/${format}`, '--merge-output-format', 'mp4/mkv'];
  return ['-f', format];
}

const PROG = 'VXPROG ';
const FILE = 'VXFILE ';

// 파일 이름에 쓸 수 없는 문자를 바꾸고, yt-dlp 출력 템플릿의 %를 이스케이프
function safeName(title) {
  return title.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 150).replace(/%/g, '%%') || 'video';
}

// 설정의 자막 언어 값 검사(PC·안드로이드 공용): 'ko,en', 'en.*', 'all,-live_chat' 등
export const SUB_LANGS_RE = /^[\w.*+\-]+(,[\w.*+\-]+)*$/;
// 최대 속도(yt-dlp --limit-rate, 초당 바이트): '500K', '5M', '1.5M'
export const RATE_RE = /^\d{1,6}(\.\d{1,3})?[KMG]?$/i;
// 파일 이름 규칙: 제목 [ID] / 채널명 - 제목 [ID] / 날짜_제목 [ID]
export const NAME_STYLES = ['title', 'channel', 'date'];

// 설정 → 다운로드 작업(job._fmt)에 담을 값. 작업을 만들 때의 설정을 쓴다
export function downloadPrefs(s = {}) {
  return { subLangs: s.writeSubs ? s.subLangs : '', nameStyle: s.nameStyle, channelDir: !!s.channelDir, rateLimit: s.rateLimit || '' };
}

const CHANNEL = '%(channel,uploader|unknown).80B';
// 주소에서 만든 짧은 구분값(FNV-1a). 2·3단계 항목은 yt-dlp ID가 index·master처럼 겹칠 수 있다
export function urlTag(url) {
  let h = 0x811c9dc5;
  for (const c of String(url)) h = Math.imul(h ^ c.codePointAt(0), 0x01000193) >>> 0;
  return h.toString(36).padStart(7, '0');
}
// ID를 늘 붙여, 채널·제목·날짜가 같은 다른 영상이 "이미 받음"으로 건너뛰어지지 않게 한다
function outputName(fmt, title, url) {
  const t = title ? safeName(title) : '%(title).150B';
  const prefix = fmt?.nameStyle === 'channel' ? `${CHANNEL} - ` : fmt?.nameStyle === 'date' ? '%(upload_date>%Y-%m-%d|unknown)s_' : '';
  return `${prefix}${t} [${title && url ? urlTag(url) : '%(id)s'}].%(ext)s`;
}

// 다운로드 인자(마지막이 '--', 그 뒤에 url을 붙인다).
// title: 2·3단계 항목처럼 yt-dlp가 아는 제목이 의미 없을 때 쓸 파일 이름
// fmt: formatArgs 값 + downloadPrefs 값. subLangs가 비어 있거나 MP3(음성)이면 자막을 받지 않는다
// url: title이 있을 때 파일 이름 구분값에 쓴다
export function downloadArgs({ fmt, outDir, title, url, fragments = 4, access, pluginArgs = [] }) {
  const sep = outDir.includes('\\') ? '\\' : '/';
  const name = (fmt?.channelDir ? CHANNEL + sep : '') + outputName(fmt, title, url);
  const format = formatArgs(fmt);
  const subs = fmt?.subLangs && fmt.format !== 'audio'
    ? ['--write-subs', '--write-auto-subs', '--sub-langs', fmt.subLangs, ...(format.includes('--merge-output-format') ? ['--embed-subs'] : [])]
    : [];
  return [
    ...format,
    ...subs,
    ...(fmt?.rateLimit ? ['--limit-rate', fmt.rateLimit] : []),
    '-o', outDir.replace(/[\\/]+$/, '') + sep + name,
    // --print는 조용한 모드를 켜므로 진행 출력과 후처리 로그를 다시 켠다
    '--no-quiet', '--progress', '--newline', '--no-colors', '--no-mtime', '--windows-filenames', ...ENCODING,
    '-N', String(Math.max(1, Math.min(16, fragments | 0 || 4))),
    '--progress-template', `download:${PROG}%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress._downloaded_bytes_str)s|%(progress._total_bytes_str)s|%(progress._total_bytes_estimate_str)s`,
    '--print', `after_move:${FILE}%(filepath)s`,
    ...pluginArgs,
    ...accessArgs(access),
    '--',
  ];
}

// 다운로드 출력 한 줄씩 해석해 onUpdate(patch)/onLog(line)를 부른다. file()은 마지막 파일 경로
export function downloadLineHandler({ onUpdate, onLog }) {
  let file = null;
  const clean = (s) => (s || '').trim().replace(/^N\/A$|^NA$/, '') || null;
  return {
    file: () => file,
    handle(line) {
      if (!line || !line.trim()) return;
      if (line.startsWith(PROG)) {
        const [pct, speed, eta, done, total, est] = line.slice(PROG.length).split('|');
        const p = parseFloat(pct);
        onUpdate({ status: 'downloading', percent: Number.isFinite(p) ? p : null, speed: clean(speed), eta: clean(eta), downloaded: clean(done), total: clean(total) || (clean(est) ? '~' + clean(est) : null) });
        return;
      }
      if (line.startsWith(FILE)) { file = line.slice(FILE.length).trim(); onUpdate({ file }); return; }
      onLog(line);
      if (/^\[(Merger|ExtractAudio|VideoConvertor|FixupM3u8|FixupM4a|FixupStretched)\]/.test(line)) onUpdate({ status: 'merging', percent: null });
      else if (/^\[download\] Destination:/.test(line)) onUpdate({ status: 'downloading' });
      else if (/has already been downloaded/.test(line)) {
        const m = line.match(/\[download\] (.+) has already been downloaded/);
        if (m) { file = m[1]; onUpdate({ file, percent: 100 }); }
      }
    },
  };
}
