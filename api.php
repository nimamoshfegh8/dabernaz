<?php
/* Dabernaz PHP API fallback for standard cPanel hosting. */
declare(strict_types=1);

$https = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') || (($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '') === 'https');
session_name('dabernaz_php_session');
ini_set('session.gc_maxlifetime', (string)(60 * 60 * 24 * 30));
ini_set('session.cookie_lifetime', (string)(60 * 60 * 24 * 30));
session_set_cookie_params([
    'lifetime' => 60 * 60 * 24 * 30,
    'path' => '/',
    'secure' => $https,
    'httponly' => true,
    'samesite' => 'Strict',
]);
session_start();

const DABERNAZ_REGISTRATION_WINDOW_MS = 150000;
const DABERNAZ_MIN_PLAYERS = 2;
const DABERNAZ_MAX_CARDS_PER_PLAYER = 5;
const DABERNAZ_DRAW_INTERVAL = 3;
$privateDir = __DIR__ . '/.private';
$dbFile = $privateDir . '/store-php.json';
$lockFile = $privateDir . '/store-php.lock';

function send_json(int $status, array $data): never {
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store, private');
    header('X-Content-Type-Options: nosniff');
    header('Referrer-Policy: strict-origin-when-cross-origin');
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}
function request_body(): array {
    $raw = file_get_contents('php://input');
    if ($raw === false || strlen($raw) > 32768) send_json(413, ['error' => 'درخواست بیش از حد بزرگ است.']);
    if ($raw === '') return [];
    $value = json_decode($raw, true);
    if (!is_array($value)) send_json(400, ['error' => 'داده ارسالی معتبر نیست.']);
    return $value;
}
function validate_write_origin(): void {
    $origin = trim((string)($_SERVER['HTTP_ORIGIN'] ?? ''));
    if ($origin !== '') {
        $host = (string)($_SERVER['HTTP_HOST'] ?? '');
        $scheme = (($_SERVER['HTTPS'] ?? '') !== '' && ($_SERVER['HTTPS'] ?? '') !== 'off')
            || strtolower((string)($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '')) === 'https'
            ? 'https' : 'http';
        $expected = strtolower($scheme . '://' . $host);
        if (!hash_equals($expected, strtolower(rtrim($origin, '/')))) {
            send_json(403, ['error' => 'مبدأ درخواست معتبر نیست.']);
        }
        return;
    }
    if (strtolower((string)($_SERVER['HTTP_SEC_FETCH_SITE'] ?? '')) === 'cross-site') {
        send_json(403, ['error' => 'مبدأ درخواست معتبر نیست.']);
    }
}

function text_length(string $value): int {
    $count = preg_match_all('/./us', $value, $matches);
    return $count === false ? strlen($value) : $count;
}
function public_user(array $user): array {
    return [
        'id' => $user['id'], 'name' => $user['name'], 'email' => $user['email'],
        'memberId' => $user['memberId'], 'createdAt' => $user['createdAt'],
        'stats' => $user['stats'] ?? ['gamesPlayed' => 0, 'wins' => 0, 'points' => 0],
        'bingoCoins' => (int)($user['bingoCoins'] ?? 0),
        'coinTransactions' => array_slice($user['coinTransactions'] ?? [], 0, 50),
    ];
}
function fresh_room(string $id): array {
    return ['id'=>$id,'status'=>'waiting','queue'=>[],'cardCounts'=>[],'queuedCards'=>[],'players'=>[],
        'calledNumbers'=>[],'winners'=>['line'=>null,'full'=>null],'registrationStartedAt'=>null,'registrationDeadline'=>null,
        'startedAt'=>null,'finishedAt'=>null,'nextDrawAt'=>null,'updatedAt'=>time(),'resultsRecorded'=>false];
}
function random_int_safe(int $min, int $max): int { return random_int($min, $max); }
function secure_shuffle(array $items): array {
    for ($i = count($items) - 1; $i > 0; $i--) {
        $j = random_int(0, $i);
        [$items[$i], $items[$j]] = [$items[$j], $items[$i]];
    }
    return $items;
}
function make_card(): array {
    $grid = array_fill(0, 3, array_fill(0, 9, false));
    for ($r=0; $r<3; $r++) {
        $cols = secure_shuffle(range(0, 8));
        foreach (array_slice($cols, 0, 5) as $c) $grid[$r][$c] = true;
    }
    $counts = array_fill(0, 9, 0);
    for ($c=0; $c<9; $c++) for ($r=0; $r<3; $r++) if ($grid[$r][$c]) $counts[$c]++;
    for ($missing=0; $missing<9; $missing++) {
        if ($counts[$missing] > 0) continue;
        $moves=[];
        for ($r=0; $r<3; $r++) if (!$grid[$r][$missing]) {
            for ($donor=0; $donor<9; $donor++) if ($grid[$r][$donor] && $counts[$donor] > 1) $moves[]=[$r,$donor];
        }
        if (!$moves) throw new RuntimeException('ساخت کارت معتبر ممکن نشد.');
        [$r,$donor] = $moves[random_int(0, count($moves)-1)];
        $grid[$r][$donor]=false; $grid[$r][$missing]=true; $counts[$donor]--; $counts[$missing]++;
    }
    $card = array_map(fn($row) => array_map(fn($v) => $v ? 0 : null, $row), $grid);
    for ($c=0; $c<9; $c++) {
        $min = $c===0 ? 1 : $c*10;
        $max = $c===8 ? 90 : $c*10+9;
        $places=[];
        for ($r=0; $r<3; $r++) if ($card[$r][$c] === 0) $places[]=$r;
        $values=secure_shuffle(range($min,$max)); $values=array_slice($values,0,count($places)); sort($values);
        foreach ($places as $i=>$r) $card[$r][$c]=$values[$i];
    }
    return $card;
}
function line_complete(array $card, array $called): bool {
    $set = array_fill_keys($called, true);
    foreach ($card as $row) {
        $numbers = array_values(array_filter($row, fn($n) => is_int($n)));
        if (count($numbers) === 5 && count(array_filter($numbers, fn($n) => isset($set[$n]))) === 5) return true;
    }
    return false;
}
function full_complete(array $card, array $called): bool {
    $numbers=[]; foreach ($card as $row) foreach ($row as $n) if (is_int($n)) $numbers[]=$n;
    if (count($numbers)!==15) return false;
    $set=array_fill_keys($called,true);
    foreach ($numbers as $n) if (!isset($set[$n])) return false;
    return true;
}
function finish_room(array &$room, array &$db): void {
    if (empty($room['resultsRecorded']) && !empty($room['startedAt'])) {
        $winnerMemberIds=[];
        foreach (['line','full'] as $stage) {
            $winner=$room['winners'][$stage]??null;
            if (is_array($winner) && !empty($winner['memberId'])) {
                $winnerMemberIds[(string)$winner['memberId']]=true;
            }
        }
        foreach (($room['players']??[]) as $player) {
            $i=get_user_index($db,(string)($player['userId']??''));
            if ($i<0) continue;
            $stats=$db['users'][$i]['stats']??['gamesPlayed'=>0,'wins'=>0,'points'=>0];
            $stats['gamesPlayed']=min(100000000,(int)($stats['gamesPlayed']??0)+1);
            if (isset($winnerMemberIds[(string)($player['memberId']??'')])) {
                $stats['wins']=min(100000000,(int)($stats['wins']??0)+1);
                $stats['points']=min(1000000000,(int)($stats['points']??0)+10);
            }
            $db['users'][$i]['stats']=$stats;
        }
        $room['resultsRecorded']=true;
    }
    $room['status']='finished'; $room['finishedAt']=time(); $room['updatedAt']=time(); $room['nextDrawAt']=null;
}
function start_room(array &$room, array $db): bool {
    if (($room['status'] ?? '') !== 'waiting' || count($room['queue'] ?? []) < DABERNAZ_MIN_PLAYERS) return false;
    $players=[];
    foreach ($room['queue'] as $userId) {
        $user=null; foreach ($db['users'] as $candidate) if ($candidate['id']===$userId) { $user=$candidate; break; }
        if (!$user) continue;
        $cards=$room['queuedCards'][$userId] ?? [];
        if (!is_array($cards) || !$cards) continue;
        $players[]=['userId'=>$userId,'name'=>$user['name'],'memberId'=>$user['memberId'],'cards'=>$cards];
    }
    if (count($players) < DABERNAZ_MIN_PLAYERS) return false;
    $room['players']=$players; $room['queue']=[]; $room['queuedCards']=[]; $room['cardCounts']=[]; $room['status']='playing';
    $room['calledNumbers']=[]; $room['winners']=['line'=>null,'full'=>null]; $room['startedAt']=time();
    $room['finishedAt']=null; $room['nextDrawAt']=time()+DABERNAZ_DRAW_INTERVAL; $room['updatedAt']=time(); $room['resultsRecorded']=false;
    return true;
}
function refund_expired_waiting_room(array &$room, array &$db): bool {
    $now=gmdate('c');
    foreach (($room['queue']??[]) as $userId) {
        $amount=max(0,(int)(($room['entryPayments'][$userId]??0)));
        $i=get_user_index($db,$userId);
        if ($i>=0 && $amount>0) {
            $db['users'][$i]['balance']=max(0,(int)($db['users'][$i]['balance']??0))+$amount;
            $db['users'][$i]['transactions']=$db['users'][$i]['transactions']??[];
            array_unshift($db['users'][$i]['transactions'],['amount'=>$amount,'title'=>'لغو سانس به‌دلیل نرسیدن حداقل دو بازیکن؛ بازگشت وجه کارت','date'=>$now]);
        }
    }
    $room=fresh_room($room['id']);
    return true;
}
function advance_waiting_room(array &$room, array &$db): bool {
    if (($room['status'] ?? '') !== 'waiting') return false;
    if (!empty($room['queue']) && empty($room['registrationDeadline'])) {
        $updated=(int)($room['updatedAt'] ?? time());
        $started=$updated > 1000000000000 ? $updated : $updated * 1000;
        $room['registrationStartedAt']=$started;
        $room['registrationDeadline']=$started + DABERNAZ_REGISTRATION_WINDOW_MS;
    }
    if (empty($room['registrationDeadline']) ||
        (int)$room['registrationDeadline'] > (int)floor(microtime(true)*1000)) return false;
    if (count($room['queue'] ?? []) < DABERNAZ_MIN_PLAYERS) return refund_expired_waiting_room($room,$db);
    return start_room($room,$db);
}
function award_bingo_coin(array &$db, string $userId, int $amount, string $title): void {
    foreach ($db['users'] as &$user) if (($user['id'] ?? '') === $userId) {
        $user['bingoCoins'] = min(1000000000, (int)($user['bingoCoins'] ?? 0) + $amount);
        $user['coinTransactions'] = $user['coinTransactions'] ?? [];
        array_unshift($user['coinTransactions'], ['amount'=>$amount,'title'=>$title,'date'=>gmdate('c')]);
        $user['coinTransactions'] = array_slice($user['coinTransactions'], 0, 50);
        break;
    }
    unset($user);
}
function advance_room(array &$room, array &$db): void {
    if (($room['status'] ?? '') === 'waiting') {
        advance_waiting_room($room,$db);
    }
    if (($room['status'] ?? '') !== 'playing') return;
    $now=time(); $guard=0;
    while ($room['status']==='playing' && !empty($room['nextDrawAt']) && $room['nextDrawAt'] <= $now && $guard < 90) {
        $guard++;
        $remaining=array_values(array_diff(range(1,90),$room['calledNumbers']));
        if (!$remaining) { finish_room($room,$db); break; }
        $number=$remaining[random_int(0,count($remaining)-1)];
        $room['calledNumbers'][]=$number;
        foreach ($room['players'] as $player) {
            if ($room['winners']['line']===null) {
                foreach ($player['cards'] as $card) if (line_complete($card,$room['calledNumbers'])) {
                    $room['winners']['line']=['name'=>$player['name'],'memberId'=>$player['memberId'],'number'=>$number,'at'=>time()];
                    award_bingo_coin($db,$player['userId'],1,'پاداش برنده یک خط دبرنا'); break;
                }
            }
        }
        foreach ($room['players'] as $player) {
            if ($room['winners']['full']===null) {
                foreach ($player['cards'] as $card) if (full_complete($card,$room['calledNumbers'])) {
                    $room['winners']['full']=['name'=>$player['name'],'memberId'=>$player['memberId'],'number'=>$number,'at'=>time()];
                    award_bingo_coin($db,$player['userId'],2,'پاداش برنده دبرنای کامل'); break;
                }
            }
        }
        $room['updatedAt']=time(); $room['nextDrawAt'] += DABERNAZ_DRAW_INTERVAL;
        if (($room['winners']['line']!==null && $room['winners']['full']!==null) || count($room['calledNumbers'])>=90) finish_room($room,$db);
    }
}
function public_room(array $room, string $userId, array $db): array {
    $me=null; foreach ($room['players'] as $player) if ($player['userId']===$userId) {$me=$player;break;}
    $queued=in_array($userId,$room['queue'],true);
    $players=array_map(fn($p)=>['name'=>$p['name'],'memberId'=>$p['memberId']],$room['players']);
    $allPlayerCards=[];
    if (($room['status'] ?? '') === 'playing' && $me !== null) {
        foreach (($room['players'] ?? []) as $player) {
            foreach (($player['cards'] ?? []) as $cardIndex=>$card) {
                $allPlayerCards[]=['playerName'=>(string)($player['name'] ?? 'بازیکن'),'cardNumber'=>$cardIndex+1,'card'=>$card];
            }
        }
    }
    $playerCount=$room['status']==='waiting'?count($room['queue']):count($room['players']);
    $cardCount=0;
    if ($room['status']==='waiting') foreach (($room['cardCounts']??[]) as $count) $cardCount+=max(0,(int)$count);
    else foreach (($room['players']??[]) as $player) $cardCount+=count($player['cards']??[]);
    $deadline=(int)($room['registrationDeadline']??0);
    $accountIndex=get_user_index($db,$userId);
    $account=$accountIndex>=0?$db['users'][$accountIndex]:[];
    return ['id'=>$room['id'],'status'=>$room['status'],'capacity'=>null,'minPlayersToStart'=>DABERNAZ_MIN_PLAYERS,
        'maxCardsPerPlayer'=>DABERNAZ_MAX_CARDS_PER_PLAYER,'registrationWindowMs'=>DABERNAZ_REGISTRATION_WINDOW_MS,
        'registrationStartedAt'=>$room['registrationStartedAt']??null,'registrationDeadline'=>$room['registrationDeadline']??null,
        'registrationRemainingMs'=>$deadline>0?max(0,$deadline-(int)floor(microtime(true)*1000)):0,
        'playerCount'=>$playerCount,'cardCount'=>$cardCount,'queueCount'=>$playerCount,
        'players'=>$players,'calledNumbers'=>array_slice($room['calledNumbers'],-15),'allCalledNumbers'=>$room['calledNumbers'],
        'drawCount'=>count($room['calledNumbers']),'latestNumber'=>$room['calledNumbers'] ? end($room['calledNumbers']) : null,
        'winners'=>$room['winners'],'myCards'=>$me['cards'] ?? ($queued?($room['queuedCards'][$userId]??[]):[]),'allPlayerCards'=>$allPlayerCards,
        'joined'=>$queued || $me!==null,'startedAt'=>$room['startedAt'],'finishedAt'=>$room['finishedAt'],
        'myBingoCoins'=>(int)($account['bingoCoins'] ?? 0),
        'myCoinTransactions'=>array_slice($account['coinTransactions'] ?? [],0,50)];
}
function store_update(callable $callback): mixed {
    global $privateDir,$dbFile,$lockFile;
    if (!is_dir($privateDir) && !mkdir($privateDir,0700,true) && !is_dir($privateDir)) send_json(500,['error'=>'ساخت پوشه اطلاعات سرور ممکن نشد.']);
    // Defense in depth: deny HTTP access to runtime data even when .private is auto-created.
    $privateHtaccess = $privateDir . '/.htaccess';
    if (!is_file($privateHtaccess)) {
        $denyRules = "Options -Indexes\n<IfModule mod_authz_core.c>\nRequire all denied\n</IfModule>\n<IfModule !mod_authz_core.c>\nOrder allow,deny\nDeny from all\n</IfModule>\n";
        if (file_put_contents($privateHtaccess, $denyRules, LOCK_EX) === false) send_json(500,['error'=>'محافظت از پوشه اطلاعات سرور ممکن نشد.']);
        @chmod($privateHtaccess,0600);
    }
    $guard=fopen($lockFile,'c+'); if (!$guard) send_json(500,['error'=>'قفل پایگاه داده باز نشد.']);
    if (!flock($guard,LOCK_EX)) { fclose($guard); send_json(500,['error'=>'دسترسی به اطلاعات سرور ممکن نشد.']); }
    $db=['users'=>[],'rooms'=>[]];
    if (is_file($dbFile)) {
        $raw = file_get_contents($dbFile);
        $decoded = is_string($raw) ? json_decode($raw, true) : null;
        if (!is_array($decoded) || json_last_error() !== JSON_ERROR_NONE || !isset($decoded['users']) || !is_array($decoded['users'])) {
            flock($guard, LOCK_UN); fclose($guard);
            send_json(500, ['error'=>'فایل اطلاعات سرور خراب یا ناخواناست؛ برای جلوگیری از حذف اطلاعات، سرویس متوقف شد.']);
        }
        $db=$decoded;
    }
    $db['users']=is_array($db['users']??null)?$db['users']:[];
    foreach ($db['users'] as &$storedUser) { if (!isset($storedUser['bingoCoins'])) $storedUser['bingoCoins']=0; if (!isset($storedUser['coinTransactions']) || !is_array($storedUser['coinTransactions'])) $storedUser['coinTransactions']=[]; if (!isset($storedUser['stats'])) $storedUser['stats']=['gamesPlayed'=>0,'wins'=>0,'points'=>0]; }
    unset($storedUser);
    $db['rooms']=is_array($db['rooms']??null)?$db['rooms']:[];
    foreach (['room5000','room10000','room20000','room50000'] as $id) if (!isset($db['rooms'][$id])) $db['rooms'][$id]=fresh_room($id);
    try {
        $result=$callback($db);
        $json=json_encode($db,JSON_UNESCAPED_UNICODE|JSON_UNESCAPED_SLASHES|JSON_PRETTY_PRINT);
        $temp=$dbFile.'.'.getmypid().'.tmp';
        if (file_put_contents($temp,$json,LOCK_EX)===false || !rename($temp,$dbFile)) throw new RuntimeException('ذخیره اطلاعات سرور ناموفق بود.');
        @chmod($dbFile,0600);
        flock($guard,LOCK_UN); fclose($guard);
        return $result;
    } catch (Throwable $e) {
        flock($guard,LOCK_UN); fclose($guard); throw $e;
    }
}

function store_read(callable $callback): mixed {
    global $privateDir,$dbFile,$lockFile;
    $guard = null;
    // Existing writes are serialized through the same lock. A read never
    // creates .private, .htaccess, the lock file, or the database itself.
    if (is_file($lockFile)) {
        $guard = fopen($lockFile, 'r');
        if (!$guard) send_json(500, ['error'=>'قفل پایگاه داده برای خواندن باز نشد.']);
        if (!flock($guard, LOCK_SH)) {
            fclose($guard);
            send_json(500, ['error'=>'دسترسی خواندنی به اطلاعات سرور ممکن نشد.']);
        }
    }

    $invalidStore = false;
    $result = null;
    try {
        $db = ['users'=>[], 'rooms'=>[]];
        if (is_file($dbFile)) {
            // Writers commit by atomic rename, so an absent lock file cannot
            // expose a partially-written JSON file.
            $raw = file_get_contents($dbFile);
            $decoded = is_string($raw) ? json_decode($raw, true) : null;
            if (!is_array($decoded) || json_last_error() !== JSON_ERROR_NONE ||
                !isset($decoded['users']) || !is_array($decoded['users'])) {
                $invalidStore = true;
            } else {
                $db = $decoded;
            }
        }
        if (!$invalidStore) {
            $db['users'] = is_array($db['users'] ?? null) ? $db['users'] : [];
            foreach ($db['users'] as &$storedUser) {
                if (!isset($storedUser['bingoCoins'])) $storedUser['bingoCoins'] = 0;
                if (!isset($storedUser['coinTransactions']) || !is_array($storedUser['coinTransactions'])) $storedUser['coinTransactions'] = [];
                if (!isset($storedUser['stats'])) $storedUser['stats'] = ['gamesPlayed'=>0,'wins'=>0,'points'=>0];
            }
            unset($storedUser);
            $db['rooms'] = is_array($db['rooms'] ?? null) ? $db['rooms'] : [];
            foreach (['room5000','room10000','room20000','room50000'] as $id) {
                if (!isset($db['rooms'][$id])) $db['rooms'][$id] = fresh_room($id);
            }
            $result = $callback($db);
        }
    } finally {
        if (is_resource($guard)) {
            flock($guard, LOCK_UN);
            fclose($guard);
        }
    }
    if ($invalidStore) {
        send_json(500, ['error'=>'فایل اطلاعات سرور خراب یا ناخواناست؛ برای جلوگیری از حذف اطلاعات، سرویس متوقف شد.']);
    }
    return $result;
}

function allow_auth_attempt(string $email): bool {
    $ip = trim((string)($_SERVER['REMOTE_ADDR'] ?? 'unknown'));
    if ($ip === '') $ip = 'unknown';
    $ipKey = hash('sha256', "ip\\0" . $ip);
    $emailKey = hash('sha256', "email\\0" . $ip . "\\0" . strtolower($email));
    $now = time();

    return store_update(function (&$db) use ($ipKey, $emailKey, $now): bool {
        $db['authAttempts'] = is_array($db['authAttempts'] ?? null) ? $db['authAttempts'] : [];
        foreach ($db['authAttempts'] as $key => $timestamps) {
            if (!is_array($timestamps)) { unset($db['authAttempts'][$key]); continue; }
            $fresh = array_values(array_filter($timestamps, fn($value) => is_numeric($value) && (int)$value > $now - 3600));
            if ($fresh) $db['authAttempts'][$key] = $fresh;
            else unset($db['authAttempts'][$key]);
        }

        $limits = [$ipKey => 60, $emailKey => 10];
        foreach ($limits as $key => $limit) {
            $recent = array_values(array_filter($db['authAttempts'][$key] ?? [], fn($value) => is_numeric($value) && (int)$value > $now - 600));
            if (count($recent) >= $limit) return false;
            $recent[] = $now;
            $db['authAttempts'][$key] = $recent;
        }
        if (count($db['authAttempts']) > 5000) {
            $db['authAttempts'] = array_slice($db['authAttempts'], -5000, null, true);
        }
        return true;
    });
}

function get_user_index(array $db, string $userId): int {
    foreach ($db['users'] as $i=>$user) if (($user['id']??'')===$userId) return $i;
    return -1;
}

$method=$_SERVER['REQUEST_METHOD'] ?? 'GET';
$path=$_GET['path'] ?? parse_url($_SERVER['REQUEST_URI'] ?? '/',PHP_URL_PATH);
$path='/'.trim((string)$path,'/');
$testMode = getenv('DABERNAZ_TEST_MODE') === '1';

// This JSON-file PHP backend is not financially or operationally equivalent to
// Cloudflare Pages Functions + D1 + the room coordinator. Keep it disabled in
// every normal deployment; test mode is only for isolated, disposable CI data.
if (!$testMode) {
    if ($path === '/api/health') {
        send_json(503, ['ok'=>false,'service'=>'dabernaz','backend'=>'php','mode'=>'disabled',
            'code'=>'PHP_FALLBACK_DISABLED']);
    }
    send_json(503, ['ok'=>false,'code'=>'PHP_FALLBACK_DISABLED',
        'error'=>'این API جایگزین امنی برای Cloudflare Pages و D1 نیست؛ عملیات از این مسیر غیرفعال است.']);
}
if (in_array($method, ['POST','PATCH','PUT','DELETE'], true)) validate_write_origin();
if ($path==='/api/health') send_json(200,['ok'=>true,'service'=>'dabernaz','backend'=>'php','mode'=>'isolated-test-only']);

if ($method==='POST' && ($path==='/api/auth/register' || $path==='/api/auth/login')) {
    $body=request_body(); $email=strtolower(trim((string)($body['email']??''))); $password=(string)($body['password']??'');
    if (!filter_var($email,FILTER_VALIDATE_EMAIL) || strlen($email)>190) send_json(400,['error'=>'ایمیل معتبر وارد کن.']);
    if (strlen($password)<8 || strlen($password)>128) send_json(400,['error'=>'رمز عبور باید بین ۸ تا ۱۲۸ نویسه باشد.']);
    if (!allow_auth_attempt($email)) send_json(429,['error'=>'تعداد تلاش‌ها زیاد است. ده دقیقه بعد دوباره تلاش کن.']);
    $result=store_update(function (&$db) use ($path,$email,$password,$body) {
        if ($path==='/api/auth/register') {
            $name=trim((string)($body['name']??''));
            if (text_length($name)<2 || text_length($name)>32) return ['status'=>400,'error'=>'نام نمایشی باید بین ۲ تا ۳۲ نویسه باشد.'];
            foreach ($db['users'] as $u) if (strtolower($u['email'])===$email) return ['status'=>409,'error'=>'با این ایمیل قبلاً حساب ساخته شده است.'];
            do {$memberId=(string)random_int(100000,999999);} while (array_filter($db['users'],fn($u)=>$u['memberId']===$memberId));
            $user=['id'=>bin2hex(random_bytes(16)),'name'=>$name,'email'=>$email,'memberId'=>$memberId,
                'passwordHash'=>password_hash($password,PASSWORD_DEFAULT),'stats'=>['gamesPlayed'=>0,'wins'=>0,'points'=>0],
                'bingoCoins'=>0,'coinTransactions'=>[],'createdAt'=>gmdate('c')];
            $db['users'][]=$user;
        } else {
            $user=null; foreach ($db['users'] as $u) if (strtolower($u['email'])===$email) {$user=$u;break;}
            if (!$user || !password_verify($password,$user['passwordHash'])) return ['status'=>401,'error'=>'ایمیل یا رمز عبور اشتباه است.'];
        }
        return ['status'=>200,'user'=>public_user($user)];
    });
    if ($result['status']!==200) send_json($result['status'],['error'=>$result['error']]);
    session_regenerate_id(true); $_SESSION['userId']=$result['user']['id']; unset($_SESSION['auth_attempts']);
    send_json(200,['ok'=>true,'user'=>$result['user']]);
}

if ($method==='GET' && $path==='/api/auth/me') {
    $userId=(string)($_SESSION['userId']??'');
    if ($userId==='') send_json(200,['ok'=>true,'user'=>null]);
    $result=store_read(function ($db) use ($userId) { $i=get_user_index($db,$userId); return $i<0?null:public_user($db['users'][$i]); });
    if (!$result) send_json(200,['ok'=>true,'user'=>null]);
    send_json(200,['ok'=>true,'user'=>$result]);
}

if ($method==='POST' && $path==='/api/auth/logout') {
    $userId=(string)($_SESSION['userId']??'');
    // Purchased waiting-room tickets remain in the shared round after logout.
    $_SESSION=[]; if (ini_get('session.use_cookies')) { $p=session_get_cookie_params(); setcookie(session_name(),'',time()-42000,$p['path'],$p['domain'],$p['secure'],$p['httponly']); }
    session_destroy(); send_json(200,['ok'=>true]);
}

$userId=(string)($_SESSION['userId']??'');
if ($userId==='') send_json(401,['error'=>'برای ادامه ابتدا وارد حساب کاربری شو.']);
if ($method==='PATCH' && $path==='/api/profile') {
    $body=request_body(); $name=trim((string)($body['name']??''));
    if (text_length($name)<2 || text_length($name)>32) send_json(400,['error'=>'نام نمایشی باید بین ۲ تا ۳۲ نویسه باشد.']);
    $result=store_update(function (&$db) use ($userId,$name) { $i=get_user_index($db,$userId); if($i<0)return null; $db['users'][$i]['name']=$name; return public_user($db['users'][$i]); });
    if (!$result) send_json(404,['error'=>'حساب کاربری پیدا نشد.']); send_json(200,['ok'=>true,'user'=>$result]);
}
if ($method==='POST' && $path==='/api/games/result') {
    // Client-submitted win flags are untrusted; outcomes must be computed by
    // the server-authoritative /api/games/start and /api/games/move routes.
    send_json(405, ['error'=>'نتیجه بازی فقط از مسیر حرکت‌های معتبر سرور محاسبه می‌شود.']);
}

if (preg_match('~^/api/rooms/(room5000|room10000|room20000|room50000)(?:/(join|leave|next))?$~',$path,$m)) {
    if (getenv('DABERNAZ_TEST_MODE') !== '1') {
        send_json(503,['ok'=>false,'code'=>'ROOM_COORDINATOR_UNAVAILABLE',
            'error'=>'زیرساخت امن اتاق بازی در این Backend فعال نیست؛ خرید کارت موقتاً غیرفعال است.']);
    }
    $roomId=$m[1]; $action=$m[2]??'';
    if ($method==='GET' && $action==='') {
        $room=store_read(function ($db) use ($roomId,$userId) { return public_room($db['rooms'][$roomId],$userId,$db); });
        send_json(200,['ok'=>true,'room'=>$room]);
    }
    if ($method==='POST' && $action==='next') {
        $room=store_update(function (&$db) use ($roomId,$userId) {
            $room=&$db['rooms'][$roomId];
            advance_room($room,$db);
            if($room['status']==='finished') $room=fresh_room($roomId);
            if($room['status']==='playing') return ['error'=>'این سانس هنوز در حال اجراست و امکان باز کردن سانس بعدی وجود ندارد.','status'=>409,'room'=>public_room($room,$userId,$db)];
            return ['room'=>public_room($room,$userId,$db)];
        });
        if(isset($room['error'])) send_json($room['status'],['error'=>$room['error'],'room'=>$room['room']]);
        send_json(200,['ok'=>true,'room'=>$room['room']]);
    }
    if ($method==='POST' && $action==='join') {
        $body=request_body();
        if (($body['purchaseConfirmed']??false)!==true) send_json(400,['error'=>'برای خرید کارت باید خرید را جداگانه تأیید کنی.']);
        $requestedCards=$body['cardsCount']??1;
        if (!is_int($requestedCards) && !(is_string($requestedCards) && preg_match('/^[1-9][0-9]*$/D',$requestedCards))) {
            send_json(400,['error'=>'تعداد کارت معتبر نیست.']);
        }
        $cardCount=(int)$requestedCards;
        if ($cardCount<1 || $cardCount>DABERNAZ_MAX_CARDS_PER_PLAYER) {
            send_json(400,['error'=>'در هر درخواست حداکثر ۵ کارت مجاز است.']);
        }
        $room=store_update(function (&$db) use ($roomId,$userId,$cardCount) {
            $room=&$db['rooms'][$roomId]; advance_room($room,$db);
            if($room['status']==='finished') return ['error'=>'ابتدا سانس بعدی را باز کن؛ خرید کارت در مرحله جداگانه انجام می‌شود.','status'=>409,'room'=>public_room($room,$userId,$db)];
            if($room['status']==='playing') return ['error'=>'این سانس در حال اجراست. بعد از پایان وارد سانس بعدی شو.','status'=>409,'room'=>public_room($room,$userId,$db)];
            $currentCards=max(0,(int)($room['cardCounts'][$userId]??0));
            if($currentCards+$cardCount>DABERNAZ_MAX_CARDS_PER_PLAYER) return ['error'=>'حداکثر ۵ کارت برای هر حساب در هر سانس مجاز است.','status'=>409,'room'=>public_room($room,$userId,$db)];
            $addCards=$cardCount;
            if(!in_array($userId,$room['queue'],true)) {
                $room['queue'][]=$userId;
                if(empty($room['registrationStartedAt'])) {
                    $room['registrationStartedAt']=(int)floor(microtime(true)*1000);
                    $room['registrationDeadline']=$room['registrationStartedAt']+DABERNAZ_REGISTRATION_WINDOW_MS;
                }
            }
            $room['cardCounts'][$userId]=$currentCards+$addCards;
            $room['queuedCards'][$userId]=$room['queuedCards'][$userId]??[];
            for($i=0;$i<$addCards;$i++) $room['queuedCards'][$userId][]=make_card();
            $room['updatedAt']=time();
            advance_waiting_room($room,$db);
            return ['room'=>public_room($room,$userId,$db)];
        });
        if(isset($room['error'])) send_json($room['status'],['error'=>$room['error'],'room'=>$room['room']]);
        send_json(200,['ok'=>true,'room'=>$room['room']]);
    }
    if ($method==='POST' && $action==='leave') {
        $room=store_update(function (&$db) use ($roomId,$userId) { $room=&$db['rooms'][$roomId];
            if($room['status']==='waiting' && in_array($userId,$room['queue'],true))
                return ['error'=>'خروج دستی پس از ثبت خرید ممکن نیست؛ اگر در پایان مهلت فقط یک بازیکن خریده باشد، کل خریدهای او به‌صورت خودکار و فقط یک‌بار بازپرداخت می‌شوند.','status'=>409,'room'=>public_room($room,$userId,$db)];
            return ['room'=>public_room($room,$userId,$db)];
        });
        if(isset($room['error'])) send_json($room['status'],['error'=>$room['error'],'room'=>$room['room']]);
        send_json(200,['ok'=>true,'room'=>$room['room']]);
    }
}
send_json(404,['error'=>'مسیر API پیدا نشد.']);
