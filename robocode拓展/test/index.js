const { ArgumentType, BlockType, ScratchBlocks, formatMessage, send } =
    window.Scratch;

class TeStQmZxNvRbLhJdWkCpBlock {
    constructor(runtime) {
        /**
         * The runtime instantiating this block package.
         * @type {Runtime}
         */
        this.runtime = runtime;
    }

    /**
     * 判断当前正在编程的控制器型号。
     *
     * 两种控制器的屏幕方向是反的，任务面板必须分别排版：
     *   M6      320(X) x 240(Y)  横屏
     *   E6/E7   240(X) x 320(Y)  竖屏
     *
     * 优先读应用状态里的「当前设备扩展」；读不到就返回空串，
     * 由积木上的「控制器」下拉兜底（自动 / M6 / E6）。
     */
    static _detectDevice() {
        try {
            const win = typeof window !== "undefined" ? window : null;
            const st =
                win && win.appStore && typeof win.appStore.getState === "function"
                    ? win.appStore.getState()
                    : null;
            const ext =
                st && st.scratchGui && st.scratchGui.extension
                    ? st.scratchGui.extension.selectDeviceExtions
                    : null;
            if (!ext) return "";
            const raw = String(
                ext.extensionId || ext.id || ext.device || ext.deviceName || ""
            );
            if (/M6/i.test(raw)) return "M6";
            if (/E6|E7/i.test(raw)) return "E6";
        } catch (e) {
            /* 拿不到就当未知，交给下拉 */
        }
        return "";
    }

    static _generateCode() {
        /**
         * 面板生成期状态。
         * > 0 表示当前正在生成「任务面板」里某个任务的积木体。
         * 此时显示类积木（显示舵机角度 / 显示马达编码值）会改成生成
         * 「每帧刷新」形式的函数并注册给面板，而不是自己开一个 while True，
         * 否则任务永远不会返回，面板的触摸轮询会被卡死，而且两边画面互相覆盖。
         */
        let panelDepth = 0;
        const inPanel = () => panelDepth > 0;

        /**
         * 场地学习底层。流程和用词对齐「设置程序」里的场地学习：
         *   扫描场地 -> 结果检测 -> 光电健康参考指数
         *
         * 手动跑一次，学完给一个 0~100 的健康指数：
         *   指数 >= _SITE_PASS_SCORE(60) -> 阈值写进控制器，显示「设置成功」+ 两声提示音
         *   指数 <  60                  -> 不写阈值，显示「请重新学习」+ 三声提示音
         * 阈值由控制器自己保存，重跑程序仍然有效，所以确认成功后把积木删掉即可。
         *
         * 4 光电（默认 P1~P4）：
         *   反复采样 sensor.GetLightSensor(p)（0~4095，越白数值越大），
         *   每一路都保留完整样本，扫完再统一算（见 _site_calc）：
         *     lo / hi = 样本的 P10 / P90 —— 截掉两端各 10% 的异常值，
         *               比 min/max 抗噪（一个反光点不会把阈值带偏）
         *     阈值     = 1D k-means(k=2) 迭代 5 次，收敛到「黑样本均值」和
         *               「白样本均值」的中点；黑白分布不对称时比简单中点更准
         *     样本黑白两侧占比都要 >= 15%，否则判这一路「样本不足」
         *   健康指数 = 四路里最小的（hi - lo） * 100 / _SITE_FULL_SPAN，上限 100。
         *   成功时阈值写回 sensor.SetLightSensorThreshold(p, 阈值)。
         *   之后 sensor.GetLightSensorData(p) 就能直接用：
         *       1 = 光值低于阈值（压黑线）   0 = 高于阈值（白）
         *
         *   「让车记住」：成功时再把每路的黑白差写进 E001~E004（P1~P4），
         *   断电不丢。读的一方用「中点 ± 黑白差/2」还原压线 / 底色两个光值，
         *   所以 PID巡线 这类扩展重跑程序时不用再教一遍。
         *   只动 E001~E004（用户自由存放区），E025 之后是加密学习值，绝不能写。
         *
         * 循迹卡（BE-1149，默认插 P1）：
         *   先调卡片自带的自动扫描 trace.SetTraceV2I2Threshold(端口, 秒)
         *   （官方做法，固件兼容性最好）；再自己采 2 秒相对值，用同一套算法
         *   算阈值，用 trace.SetTraceV2Threshold(端口, 通道, 阈值) 写回去
         *   （0~255，和命令 1~7 的相对值同量纲）。写不进去也不影响——
         *   卡片自己扫的那一套还在。
         */
        const SITE_CORE = `
# ============================================================
#  场地学习  —— 由「数据测试」扩展自动生成
#
#  流程和用词对齐「设置程序」里的场地学习：
#      扫描场地  ->  结果检测  ->  光电健康参考指数
#
#  手动跑一次就行：学完给一个 0~100 的健康指数，
#      指数 >= _SITE_PASS_SCORE  -> 阈值写入控制器，显示「设置成功」+ 两声提示音
#      指数 <  _SITE_PASS_SCORE  -> 不写阈值，显示「请重新学习」+ 三声提示音
#  确认「设置成功」之后，这个积木就可以从程序里删掉了
#  （阈值存在控制器里，重跑程序仍然有效，不需要每次重学）。
#
#  4 光电（默认 P1~P4）：
#      在黑白线之间来回移动，每一路都保留完整样本，扫完统一算：
#          lo / hi = P10 / P90   （截掉两端各 10% 的异常值，比 min/max 抗噪）
#          阈值     = 1D k-means(k=2) 迭代收敛到两类均值的中点
#      黑白差越大说明对比越明显。指数取四路里最差那一路：
#          健康指数 = 最小黑白差 * 100 / _SITE_FULL_SPAN   （上限 100）
#      成功时阈值写回控制器：
#          sensor.SetLightSensorThreshold(端口, 阈值)
#      之后 sensor.GetLightSensorData(端口) 可以直接用：
#          1 = 光值低于阈值（压黑线）     0 = 高于阈值（白）
#
#      同时把每路的黑白差写进控制器 E001~E004（P1~P4 各一个地址），
#      这样「PID巡线」扩展开机就能读回来还原示教值，不用每次重跑都重学：
#          中点 = sensor.GetLightSensorThreshold(端口)
#          黑白差 = rcu.GetData(E001 + 端口 - 1)
#          压线光值 / 底色光值 = 中点 ∓ 黑白差/2
#      E001~E007 是官方的「用户自由存放数据区」，明文、断电不丢；
#      E025 之后是加密的学习值，写了会让官方程序算错，所以只动 E001~E004。
#      评分不合格时不写（保持上一次的好数据），屏幕会提示「没记住」。
#
#  循迹卡（BE-1149，默认插在 P1）：
#      先调卡片自带的自动扫描：trace.SetTraceV2I2Threshold(端口, 秒数)
#      （官方做法，固件兼容性最好）；再自己采 2 秒相对值，用同一套
#      分位数 + 迭代均值算阈值，用 trace.SetTraceV2Threshold(端口, 通道, 阈值)
#      写回去（0~255，与命令 1~7 的相对值同量纲）。
#      写不进去也不影响——卡片自己扫的那一套还在。
#      阈值仍可用命令 11~17 读回显示。
# ============================================================

_SITE_FULL_SPAN = 2000      # 4 光电：黑白差达到这个值就是满分
_SITE_FULL_TRACE = 150      # 循迹卡：相对值差达到这个值就是满分
_SITE_PASS_SCORE = 60       # 健康指数 >= 这个值算「设置成功」，否则提示重新学习
_SITE_TRACE_PORT = 1        # 循迹卡插在哪个端口（P1~P8）
_SITE_SCORE = 0             # 最近一次的评分

# ---- 「让车记住」：学完把黑白差写进控制器的用户自由存放区 ----
#   E001~E007 是官方的「用户自由存放数据区」，明文、可读可写、断电不丢；
#   E025 之后的学习值是加密的（芯片 ID 异或），写了官方程序反而会算错，绝对不要碰。
#   这里只占 E001~E004（对应 P1~P4），每路存一个「黑白差」：
#       中点（压线+底色)/2 已经由 sensor.SetLightSensorThreshold 存好了，
#       两个数合起来就能还原「压线光值」和「底色光值」，4 个地址刚好够 4 路。
#       存的是绝对值，黑白方向由读的一方按自己的「巡线颜色」判断。
_SITE_SAVE_SPAN = 1         # 1 = 学完自动记住；0 = 只写阈值不记（不改 E 区）
_SITE_SPAN_BASE = 1         # 起始地址：P1~P4 -> E001~E004
_SITE_SPAN_MAX = 4095       # 12 位 ADC 满量程（0~4095），超出按满量程存


def _site_pad(s, n):
    # 这块屏不会自动擦掉旧字符：字符串变短时必须补空格，否则会残留上一次的数字
    s = str(s)
    while len(s) < n:
        s = s + " "
    return s


def _site_mode(mode):
    # mode: 0 = 自动（读 E007），4 = 强制 4 光电，7 = 强制循迹卡
    if mode == 0:
        mode = rcu.GetData(7)
    if mode == 7:
        return 7
    return 4


def _site_score(span, full):
    # 黑白差换算成 0~100 的评分，越大说明黑白对比越明显
    s = span * 100 // full
    if s > 100:
        s = 100
    if s < 0:
        s = 0
    return s


def _site_pct(ss, p):
    # ss 已升序，取第 p 百分位（p 用整数，如 10 / 90）
    n = len(ss)
    if n < 1:
        return 0
    i = n * p // 100
    if i > n - 1:
        i = n - 1
    return ss[i]


def _site_calc(ss):
    # 一路样本（已升序）-> (lo, hi, thr, ok)
    #
    # 为什么要比「最小/最大取中点」更复杂：
    #   1) min/max 对单个异常点极敏感。车经过反光贴、场地有个亮点，
    #      最大值就被拉高一次，阈值跟着偏，整场都不准。
    #      这里用 P10 / P90 截掉两端各 10% 的极端样本。
    #   2) 黑白分布往往不对称（黑线窄、白底宽），中点不是最优分界。
    #      用 1D k-means（k=2）迭代几次，阈值会收敛到「黑样本均值」和
    #      「白样本均值」的正中间，更贴合实际分布。
    #   3) 顺便判断这一路到底有没有扫到线：黑白两侧样本都至少占 15%，
    #      否则说明一直停在黑里或白里，这次数据不能用。
    n = len(ss)
    if n < 8:
        return 0, 0, 0, 0
    lo = _site_pct(ss, 10)
    hi = _site_pct(ss, 90)
    if hi - lo < 1:
        return lo, hi, lo, 0
    thr = (lo + hi) // 2
    c0 = 0
    c1 = 0
    for _k in range(5):
        s0 = 0
        c0 = 0
        s1 = 0
        c1 = 0
        for v in ss:
            if v <= thr:
                s0 = s0 + v
                c0 = c0 + 1
            else:
                s1 = s1 + v
                c1 = c1 + 1
        if c0 == 0 or c1 == 0:
            break
        nt = (s0 // c0 + s1 // c1) // 2
        if nt == thr:
            break
        thr = nt
    minor = c0
    if c1 < c0:
        minor = c1
    ok = 0
    if minor * 100 >= n * 15:
        ok = 1
    return lo, hi, thr, ok


def _site_save_span(lo, hi):
    # 把每路的黑白差写进控制器 E001~E004（P1~P4 各一个地址），断电不丢。
    # 只存黑白差、不存中点：中点已经由 sensor.SetLightSensorThreshold 存进控制器了，
    # 读的一方用「中点 ± 黑白差/2」就能还原压线光值和底色光值，4 个地址够 4 路。
    # 只写自己这 4 个地址，不碰官方参数区（E025 之后是加密的）。
    if _SITE_SAVE_SPAN != 1:
        return
    for i in range(4):
        span = hi[i] - lo[i]
        if span < 0:
            span = -span
        if span > _SITE_SPAN_MAX:
            span = _SITE_SPAN_MAX
        rcu.SetData(_SITE_SPAN_BASE + i, span)


def _site_beep(n):
    # 提示音：成功两声、失败三声（跟设置程序的「do re mi」/「滴滴滴」是一个意思）
    for i in range(n):
        rcu.SetInBeep(1)
        rcu.SetWaitForTime(0.08)
        rcu.SetInBeep(0)
        rcu.SetWaitForTime(0.12)


def _site_verdict(score):
    # 健康指数那一行（绿 = 设置成功 / 红 = 请重新学习），返回 1 表示成功
    if score >= _SITE_PASS_SCORE:
        rcu.SetDisplayStringXY(0, 258, _site_pad("健康指数 " + str(score) + " 设置成功", 16), 0x07E0, 0x0000, 0)
        _site_beep(2)
        return 1
    rcu.SetDisplayStringXY(0, 258, _site_pad("健康指数 " + str(score) + " 请重新学习", 16), 0xF800, 0x0000, 0)
    _site_beep(3)
    return 0


def _site_learn_4(seconds):
    global _SITE_SCORE
    rcu.SetLCDClear(0x0000)
    rcu.SetDisplayStringXY(0, 290, "扫描场地 4 光电", 0x07FF, 0x0000, 0)
    rcu.SetDisplayStringXY(0, 40, "慢速来回走，至少 3 个来回", 0xFFE0, 0x0000, 0)
    # 每一路都留完整样本，扫完统一算分位数；比边采边记极值抗噪得多
    buf = [[], [], [], []]
    n = int(seconds * 20)
    if n < 1:
        n = 1
    for k in range(n):
        for i in range(4):
            v = sensor.GetLightSensor(i + 1)
            buf[i].append(v)
            rcu.SetDisplayStringXY(0, 250 - i * 30, _site_pad("P" + str(i + 1) + " " + str(v), 14), 0x07FF, 0x0000, 0)
        rcu.SetWaitForTime(0.05)
    lo = [0, 0, 0, 0]
    hi = [0, 0, 0, 0]
    thr = [0, 0, 0, 0]
    okc = [0, 0, 0, 0]
    for i in range(4):
        buf[i].sort()
        lo[i], hi[i], thr[i], okc[i] = _site_calc(buf[i])
    # 某一侧样本不足就当这路没扫到线：黑白差记 0，直接把总分拉下来
    spans = [0, 0, 0, 0]
    for i in range(4):
        if okc[i] == 1:
            spans[i] = hi[i] - lo[i]
    span = spans[0]
    for i in range(1, 4):
        if spans[i] < span:
            span = spans[i]
    _SITE_SCORE = _site_score(span, _SITE_FULL_SPAN)
    rcu.SetLCDClear(0x0000)
    rcu.SetDisplayStringXY(0, 290, "结果检测", 0x07FF, 0x0000, 0)
    ok = _site_verdict(_SITE_SCORE)
    for i in range(4):
        if ok == 1 and okc[i] == 1:
            # 只有评分合格才写阈值：宁可保持上一次的好参数，也不写进一组烂的
            sensor.SetLightSensorThreshold(i + 1, thr[i])
        c = 0x07FF
        tag = ""
        if okc[i] == 0:
            tag = " 样本不足"
            c = 0xF800
        elif _site_score(spans[i], _SITE_FULL_SPAN) < _SITE_PASS_SCORE:
            c = 0xF800
        rcu.SetDisplayStringXY(0, 228 - i * 30, _site_pad("P" + str(i + 1) + " " + str(hi[i]) + "/" + str(lo[i]) + " " + str(thr[i]) + tag, 20), c, 0x0000, 0)
    rcu.SetDisplayStringXY(0, 58, _site_pad("最小黑白差 " + str(span), 16), 0x8410, 0x0000, 0)
    # 评分合格才记：学废了宁可保持上一次的好数据，也不写一组烂的把车带坏
    if ok == 1:
        _site_save_span(lo, hi)
        rcu.SetDisplayStringXY(0, 40, _site_pad("已记住，重跑程序不用再学", 16), 0x07E0, 0x0000, 0)
    else:
        rcu.SetDisplayStringXY(0, 40, _site_pad("没记住，仍是上一次的数据", 16), 0x8410, 0x0000, 0)


def _site_learn_trace(seconds):
    global _SITE_SCORE
    rcu.SetLCDClear(0x0000)
    rcu.SetDisplayStringXY(0, 290, "扫描场地 循迹卡", 0x07FF, 0x0000, 0)
    rcu.SetDisplayStringXY(0, 40, "慢速来回走，至少 3 个来回", 0xFFE0, 0x0000, 0)
    sec = int(seconds)
    if sec < 1:
        sec = 1
    # 先让卡片自己扫一遍（官方做法，固件兼容性最好），
    # 再自己采 2 秒相对值，用同一套分位数 + 迭代均值算出更准的阈值写回去。
    # 万一固件不支持写阈值，卡片自己扫的那一套还在，不影响使用。
    trace.SetTraceV2I2Threshold(_SITE_TRACE_PORT, sec)
    buf = [[], [], [], [], [], [], []]
    for k in range(40):
        for i in range(7):
            buf[i].append(trace.GetTraceV2I2C(_SITE_TRACE_PORT, i + 1))
        rcu.SetWaitForTime(0.05)
    lo = [0, 0, 0, 0, 0, 0, 0]
    hi = [0, 0, 0, 0, 0, 0, 0]
    thr = [0, 0, 0, 0, 0, 0, 0]
    okc = [0, 0, 0, 0, 0, 0, 0]
    for i in range(7):
        buf[i].sort()
        lo[i], hi[i], thr[i], okc[i] = _site_calc(buf[i])
    spans = [0, 0, 0, 0, 0, 0, 0]
    for i in range(7):
        if okc[i] == 1:
            spans[i] = hi[i] - lo[i]
    span = spans[0]
    for i in range(1, 7):
        if spans[i] < span:
            span = spans[i]
    _SITE_SCORE = _site_score(span, _SITE_FULL_TRACE)
    rcu.SetLCDClear(0x0000)
    rcu.SetDisplayStringXY(0, 290, "结果检测", 0x07FF, 0x0000, 0)
    ok = _site_verdict(_SITE_SCORE)
    for i in range(7):
        if ok == 1 and okc[i] == 1:
            # 阈值 0~255，和命令 1~7 的相对值同量纲
            trace.SetTraceV2Threshold(_SITE_TRACE_PORT, i + 1, thr[i])
        t = trace.GetTraceV2I2C(_SITE_TRACE_PORT, 11 + i)
        c = 0x07FF
        if okc[i] == 0 or _site_score(spans[i], _SITE_FULL_TRACE) < _SITE_PASS_SCORE:
            c = 0xF800
        rcu.SetDisplayStringXY(0, 228 - i * 26, _site_pad("CH" + str(i + 1) + " " + str(t), 14), c, 0x0000, 0)
    rcu.SetDisplayStringXY(0, 40, _site_pad("最小黑白差 " + str(span), 16), 0x8410, 0x0000, 0)


def _site_hold():
    # 面板里跑的时候，结果要停在屏幕上等你看完（点屏幕 / 按左键继续，最多 30 秒）
    t = 0
    while t < 600:
        if rcu.GetTouchScreen():
            break
        if rcu.GetLeftButton():
            break
        rcu.SetWaitForTime(0.05)
        t = t + 1


def site_learn(mode, seconds, hold):
    if _site_mode(mode) == 7:
        _site_learn_trace(seconds)
    else:
        _site_learn_4(seconds)
    if hold == 1:
        rcu.SetDisplayStringXY(0, 10, "点屏幕继续", 0x8410, 0x0000, 0)
        _site_hold()
`;

        /**
         * 自动整定 PID 底层（继电器反馈法 / Åström-Hägglund）。
         *
         * 原理：不用 P 控制，改用「继电器」——误差 > 0 就给差速 +A，< 0 就给 -A。
         * 车会自己进入稳定的等幅摆动（极限环）。测出摆动周期 Tu 和幅值 a，
         * 就能反推临界增益 Ku = 4A / (pi * a)，再用 Tyreus-Luyben 换算成 PID。
         *
         * 为什么选 TL 而不是 Ziegler-Nichols：
         *   ZN 的 Ti = Tu/2 对巡线车太激进，直道上会左右晃；
         *   TL 的 Ti = 2.2*Tu 慢得多，积分几乎不起作用，直道稳，接近手调手感。
         *
         * 测出来的三个数直接显示在屏幕上，自己抄进「PID巡线」扩展的参数表。
         * 这个积木只在整定时用，正式比赛程序里删掉即可。
         */
        const TUNE_CORE = `
# ============================================================
#  自动整定 PID —— 继电器反馈法
#
#  一次直道测试（3~6 秒）就能算出 Kp / Ki / Kd：
#    1) 车用 bang-bang 差速左右摆（误差 > 0 -> +A，< 0 -> -A）
#    2) 进入稳定等幅摆动后，测周期 Tu（拍）和幅值 a（误差峰值）
#    3) Ku = 4A / (pi * a)
#    4) Tyreus-Luyben：Kp = 0.45*Ku，Ti = 2.2*Tu，Td = Tu/6.3
#       Ki = Kp/Ti，Kd = Kp*Td
#
#  注意：
#    - 只用直道。弯道大偏差是非线性区，测出来的参数会偏软。
#    - 4 光电要先跑过「场地学习」，否则量纲不同（算出来的 Kp 会很小）。
#    - 整定过程绕开了电机死区补偿，输出是严格方波，这样 Ku 才准。
# ============================================================

_TUNE_PORT     = 1        # 循迹卡插在哪个端口
_TUNE_BASE     = 40       # 整定时的默认基础速度（积木上的「速度」参数会覆盖它）
_TUNE_CONTRAST = 300      # 循迹卡模拟值极差门槛（和 PID巡线 一致）
_TUNE_ON       = 50       # 黑度门槛（和 PID巡线 一致）
_TUNE_TICK_HZ  = 200      # 估算控制频率（拍/秒），只用来把秒换算成拍
_TUNE_MIN_A    = 8.0      # 幅值小于这个 -> 车根本没摆起来，失败
_TUNE_MAX_A    = 95.0     # 幅值大于这个 -> 快脱线了，中止
_TUNE_LOST     = 40       # 连续这么多拍读不到线 -> 失败
_TUNE_HYST     = 2.0      # 继电器滞环宽度（误差量纲 ±100）。太小会停在平衡点
_TUNE_VREF     = 80.0     # 电压补偿基准

_TUNE_WHITE   = 0         # 1 = 白线
_TUNE_OK      = 0
_TUNE_KP      = 0.0
_TUNE_KI      = 0.0
_TUNE_KD      = 0.0
_TUNE_KU      = 0.0
_TUNE_TU      = 0.0
_TUNE_AMP_A   = 0.0
_TUNE_TICKS   = 0
_TUNE_WHY     = ""
_TUNE_AMP_USED = 0.0      # 本次实际使用的振幅（可能被「速度-8」钳过）

# 4 光电：从场地学习存下的数据还原「压线光值」和「黑白差（带符号）」
_TUNE_CZ_V = [-1.0, -1.0, -1.0, -1.0]
_TUNE_CZ_S = [1.0, 1.0, 1.0, 1.0]


def _tune_pad(s, n):
    # 这块屏不会自动擦掉旧字符：字符串变短时必须补空格
    s = str(s)
    while len(s) < n:
        s = s + " "
    return s


def _tune_fmt3(v):
    # 保留 3 位小数（不用 format，兼容精简版 MicroPython）
    s = ""
    if v < 0.0:
        s = "-"
        v = -v
    n = int(v * 1000.0 + 0.5)
    q = n // 1000
    r = n - q * 1000
    if r < 10:
        return s + str(q) + ".00" + str(r)
    if r < 100:
        return s + str(q) + ".0" + str(r)
    return s + str(q) + "." + str(r)


def _tune_clamp(v):
    if v > 100.0:
        return 100
    if v < -100.0:
        return -100
    return int(v)


def _tune_trace_on():
    # E007 = 7 表示用循迹卡
    return rcu.GetData(7) == 7


def _tune_hold():
    # 结果停在屏幕上等你看完（点屏幕 / 按左键，最多 30 秒）
    t = 0
    while t < 600:
        if rcu.GetTouchScreen():
            break
        if rcu.GetLeftButton():
            break
        rcu.SetWaitForTime(0.05)
        t = t + 1


# ---------------- 读横向偏差 ----------------
# 量纲和「PID巡线」扩展保持一致（大约 ±100），这样算出来的 Kp/Ki/Kd 能直接填过去。

def _tune_err_trace():
    # 循迹卡：7 路模拟值做重心法（和 PID巡线 的 trace_black 同一套）
    lo = 4095
    hi = 0
    raw = [0, 0, 0, 0, 0, 0, 0, 0]
    for i in range(1, 8):
        v = trace.GetTraceV2I2C(_TUNE_PORT, i)
        if v < 0:
            v = 0
        elif v > 4095:
            v = 4095
        raw[i] = v
        if v < lo:
            lo = v
        if v > hi:
            hi = v
    span = hi - lo
    if span < _TUNE_CONTRAST:
        return (0.0, False)          # 没有对比度：全白 / 全黑 / 卡装太高
    sum_v = 0.0
    sum_w = 0.0
    for i in range(1, 8):
        if _TUNE_WHITE == 1:
            n = (raw[i] - lo) * 100.0 / span
        else:
            n = (hi - raw[i]) * 100.0 / span
        if n < 1.0:
            n = 1.0
        elif n > 100.0:
            n = 100.0
        if n < _TUNE_ON:
            n = 0.0
        sum_v = sum_v + n
        sum_w = sum_w + n * (i - 4)
    if sum_v < 30.0:
        return (0.0, False)
    return (sum_w / sum_v * 33.0, True)


def _tune_prep_cz():
    # 4 光电：从 E001~E004（黑白差）+ 阈值（中点）还原压线光值
    got = 0
    for i in range(1, 5):
        span = rcu.GetData(i)
        mid = sensor.GetLightSensorThreshold(i)
        if span < 50 or span > 4095:
            _TUNE_CZ_V[i - 1] = -1.0
            continue
        if mid <= 0 or mid > 4095:
            _TUNE_CZ_V[i - 1] = -1.0
            continue
        half = span // 2
        if _TUNE_WHITE == 1:
            _TUNE_CZ_V[i - 1] = mid + half
            _TUNE_CZ_S[i - 1] = -float(span)
        else:
            _TUNE_CZ_V[i - 1] = mid - half
            _TUNE_CZ_S[i - 1] = float(span)
        got = got + 1
    return got >= 2


def _tune_cz_norm(i):
    # 归一化：压线 ≈ 0，离线上 ≈ 1（黑白线通用）
    if _TUNE_CZ_V[i - 1] < 0.0:
        return None
    return (sensor.GetLightSensor(i) - _TUNE_CZ_V[i - 1]) / _TUNE_CZ_S[i - 1]


def _tune_err_cz():
    n2 = _tune_cz_norm(2)
    n3 = _tune_cz_norm(3)
    if n2 is not None and n3 is not None:
        return ((n3 - n2) * 100.0, True)
    # 没有场地学习数据：退回原始光值差（量纲几千，算出来的 Kp 会很小）
    a = float(sensor.GetLightSensor(3) - sensor.GetLightSensor(2))
    if _TUNE_WHITE == 1:
        a = -a
    return (a, True)


def _tune_err():
    if _tune_trace_on():
        return _tune_err_trace()
    return _tune_err_cz()


# ---------------- 稳定判定 ----------------

def _tune_stable(ps, pk):
    # 最近 3 个周期的周期波动 < 15%、幅值波动 < 20% 就算稳定
    n = len(ps)
    if n < 3:
        return False
    p0 = (ps[n - 1] + ps[n - 2] + ps[n - 3]) / 3.0
    a0 = (pk[n - 1] + pk[n - 2] + pk[n - 3]) / 3.0
    if p0 <= 0.0 or a0 <= 0.0:
        return False
    for i in range(n - 3, n):
        if math.fabs(ps[i] - p0) > p0 * 0.15:
            return False
        if math.fabs(pk[i] - a0) > a0 * 0.20:
            return False
    return True


# ---------------- 主循环 ----------------

def _tune_loop(amp, tmax, base):
    global _TUNE_OK, _TUNE_KP, _TUNE_KI, _TUNE_KD
    global _TUNE_KU, _TUNE_TU, _TUNE_AMP_A, _TUNE_TICKS, _TUNE_WHY, _TUNE_AMP_USED

    _TUNE_OK = 0
    _TUNE_WHY = ""
    _TUNE_TICKS = 0
    _TUNE_KP = 0.0
    _TUNE_KI = 0.0
    _TUNE_KD = 0.0
    _TUNE_AMP_USED = 0.0

    if tmax < 2.0:
        tmax = 2.0
    if tmax > 30.0:
        tmax = 30.0
    if base < 20.0:
        base = 20.0
    if base > 100.0:
        base = 100.0
    # 振幅不能吃光基础速度：基础 40、振幅 40 时内轮就是 0，超过就反转了。
    # 反转后车是「原地扭」而不是「左右摆」，测出来的东西完全不对。
    # 留 8 的余量，保证内轮始终朝前转。
    if amp > base - 8.0:
        amp = base - 8.0
    if amp < 5.0:
        amp = 5.0
    _TUNE_AMP_USED = amp

    if not _tune_trace_on():
        if not _tune_prep_cz():
            _TUNE_WHY = "没有场地学习数据"
            return False

    max_tick = int(tmax * _TUNE_TICK_HZ)
    if max_tick < 200:
        max_tick = 200

    vk = 1.0
    v = rcu.GetInVotage()
    if v > 0:
        vk = _TUNE_VREF / v

    motor.SetMotorCode(1)
    motor.SetMotorCode(2)

    # 初始强制给一个方向：车摆在正中（误差≈0）时，滞环会让输出保持 0，
    # 车不动 -> 误差永远不变 -> 等不到振荡。先推一下打破平衡点。
    prev_out = 1
    peak = 0.0
    peak_all = 0.0
    half = 0
    periods = []
    peaks = []
    lost = 0
    tick = 0
    bad = ""

    while tick < max_tick:
        tick = tick + 1
        err, got = _tune_err()

        if not got:
            lost = lost + 1
            if lost > _TUNE_LOST:
                bad = "读不到线"
                break
        else:
            lost = 0

        a = math.fabs(err)
        if a > peak:
            peak = a
        if a > peak_all:
            peak_all = a
        if a > _TUNE_MAX_A:
            bad = "摆动太大 快脱线"
            break

        # 带滞环的继电器：|误差| 小于滞环宽度时保持上一次输出。
        #   不加滞环的话，误差一接近 0 输出就变 0，车会「停」在平衡点上，
        #   永远等不到振荡 —— 继电器法必须靠滞环把车推过零点。
        if err > _TUNE_HYST:
            s = 1
        elif err < -_TUNE_HYST:
            s = -1
        else:
            s = prev_out

        if s != prev_out:
            if half > 0:
                periods.append(half * 2)
                peaks.append(peak)
            half = 0
            peak = 0.0
            if len(periods) >= 3:
                if _tune_stable(periods, peaks):
                    break
            prev_out = s
        half = half + 1

        out = amp * s
        # ★ 两种阵列的误差符号约定是反的，输出方向必须跟着反：
        #     循迹卡：误差为正 = 线偏右 -> 左轮加速（往右追）
        #     4 光电：误差为正 = 线偏左 -> 左轮减速（往左追）
        #   弄反了就是正反馈，车会直接冲出线外，整定必然失败。
        if _tune_trace_on():
            motor.SetMotor(1, _tune_clamp((base + out) * vk))
            motor.SetMotor(2, _tune_clamp((base - out) * vk))
        else:
            motor.SetMotor(1, _tune_clamp((base - out) * vk))
            motor.SetMotor(2, _tune_clamp((base + out) * vk))

    _TUNE_TICKS = tick
    motor.SetMotor(1, 0)
    motor.SetMotor(2, 0)

    if bad != "":
        _TUNE_WHY = bad
        return False
    if len(periods) < 3:
        if peak_all < _TUNE_MIN_A:
            _TUNE_WHY = "幅值太小 车没摆起来"
        else:
            _TUNE_WHY = "摆动没稳定"
        return False

    n = len(periods)
    tu = 0.0
    aa = 0.0
    for i in range(n - 3, n):
        tu = tu + periods[i]
        aa = aa + peaks[i]
    tu = tu / 3.0
    aa = aa / 3.0

    if aa < _TUNE_MIN_A:
        _TUNE_WHY = "幅值太小 车没摆起来"
        return False
    if tu < 8:
        _TUNE_WHY = "周期太短 是抖振不是振荡"
        return False

    ku = 4.0 * amp / (math.pi * aa)
    _TUNE_KU = ku
    _TUNE_TU = tu
    _TUNE_AMP_A = aa
    # 换算成 PID。
    #   Kp = 0.51*Ku  —— 比 Ziegler-Nichols 的 0.6 保守一档，比 Tyreus-Luyben 的 0.45
    #                   积极一档。实测（双积分器 + 2 拍延迟 + 阻尼的仿真对象）：
    #                   继电器法测出的 Ku 比真实临界值高约 12%，所以 0.51 实际落在
    #                   临界值的 75% 左右，既有响应又不会左右晃。
    #   Ti = Tu/2    —— ZN 的标准值，积分只做慢速纠偏
    #   Td = Tu/8    —— ZN 的标准值
    _TUNE_KP = 0.51 * ku
    _TUNE_KI = _TUNE_KP / (tu / 2.0)
    _TUNE_KD = _TUNE_KP * (tu / 8.0)
    _TUNE_OK = 1
    return True


def _tune_show(sh, hold):
    if sh < 280:
        y0 = 26
    else:
        y0 = 46
    dy = 28
    if _TUNE_OK == 1:
        rcu.SetDisplayStringXY(0, y0, _tune_pad("Kp = " + _tune_fmt3(_TUNE_KP), 18), 0x07E0, 0x0000, 0)
        rcu.SetDisplayStringXY(0, y0 + dy, _tune_pad("Ki = " + _tune_fmt3(_TUNE_KI), 18), 0x07E0, 0x0000, 0)
        rcu.SetDisplayStringXY(0, y0 + dy * 2, _tune_pad("Kd = " + _tune_fmt3(_TUNE_KD), 18), 0x07E0, 0x0000, 0)
        rcu.SetDisplayStringXY(0, y0 + dy * 3, _tune_pad("Ku " + _tune_fmt3(_TUNE_KU) + " Tu " + str(int(_TUNE_TU)) + "拍", 24), 0x8410, 0x0000, 0)
        rcu.SetDisplayStringXY(0, y0 + dy * 4, _tune_pad("幅值 " + _tune_fmt3(_TUNE_AMP_A) + " 振幅 " + str(int(_TUNE_AMP_USED)), 26), 0x8410, 0x0000, 0)
        rcu.SetInBeep(1)
        rcu.SetWaitForTime(0.08)
        rcu.SetInBeep(0)
    else:
        rcu.SetDisplayStringXY(0, y0, _tune_pad("整定失败", 12), 0xF800, 0x0000, 0)
        rcu.SetDisplayStringXY(0, y0 + dy, _tune_pad(_TUNE_WHY, 20), 0xF800, 0x0000, 0)
        rcu.SetDisplayStringXY(0, y0 + dy * 2, _tune_pad("拍数 " + str(_TUNE_TICKS), 16), 0x8410, 0x0000, 0)
        rcu.SetInBeep(1)
        rcu.SetWaitForTime(0.05)
        rcu.SetInBeep(0)
        rcu.SetWaitForTime(0.05)
        rcu.SetInBeep(1)
        rcu.SetWaitForTime(0.05)
        rcu.SetInBeep(0)
    if hold == 1:
        rcu.SetDisplayStringXY(0, sh - 20, "点屏幕继续", 0x8410, 0x0000, 0)
        _tune_hold()


def autotune_pid(spd, amp, tmax, white, sh, hold):
    # 积木入口。
    #   spd   = 整定时的基础速度（建议填比赛速度）
    #   amp   = 差速振幅
    #   tmax  = 最长秒数
    #   white = 1 白线 / 0 黑线
    global _TUNE_WHITE
    if white == 1:
        _TUNE_WHITE = 1
    else:
        _TUNE_WHITE = 0

    if spd < 20:
        spd = 20
    if spd > 100:
        spd = 100
    # 振幅超过「速度 - 8」时内轮会反转，提前告诉用户实际会用多少
    use_amp = amp
    if use_amp > spd - 8:
        use_amp = spd - 8
    if use_amp < 5:
        use_amp = 5

    rcu.SetDisplayStringXY(0, 20, "自动整定 PID", 0x07FF, 0x0000, 0)
    rcu.SetDisplayStringXY(0, 50, "放手 车要开始左右摆", 0xFFE0, 0x0000, 0)
    rcu.SetDisplayStringXY(0, 80, _tune_pad("速度 " + str(int(spd)) + " 振幅 " + str(int(use_amp)) + " " + ("白线" if _TUNE_WHITE == 1 else "黑线"), 26), 0x8410, 0x0000, 0)
    rcu.SetWaitForTime(1.0)
    ok = _tune_loop(amp, tmax, spd)
    _tune_show(sh, hold)
    return ok
`;

        /**
         * 舵机转到指定角度底层。平台上有三种舵机，驱动函数完全不同，
         * 积木第一个下拉就是选类型：
         *
         *   0 数字舵机 9520 / 9528（IIC 磁编码，0~359 度，能读回角度）
         *       servo.SetMagneticServoDegreeSpeed(端口, 角度, 速度)
         *   1 小型舵机 9524（0~270 度，360 释放，只能给时间）
         *       servo.SetSeeringEngineTime(端口, 角度, 毫秒)
         *   2 180 度舵机（0~180 度，220 释放，只能给时间）
         *       servo.SetServoTime(端口, 角度, 毫秒)
         *
         * 9520 和 9528 是同一套精简指令集，Python 接口一模一样，合并成一个选项。
         *
         * 「等它转到位」：
         *   数字舵机  轮询 servo.GetMagneticServoDegree(端口)，真到位才往下走，
         *             并带两个保护（官方 shuziduoji 同款），机构挡住也不会卡死：
         *               堵转：0.3 秒内角度几乎不动 -> 判定卡住
         *               超时：最多等 _SERVO_TIMEOUT 秒    -> 判定卡住
         *   另外两种  没有角度反馈，按额定 0.16 秒 / 60 度 算出这次要转多久，等这么久
         * 计时用「拍数」而不是 time 模块，避免多引一个依赖。
         *
         * 「转向」只对数字舵机有意义：控制器下发的只是「目标角度 + 时间」，
         * 方向由舵机固件按最短路径自己选，跨 0 度时容易从另一侧绕到机构限位上，
         * 看起来就是「往反方向转然后卡死」。所以这里按 90 度一步拆开走，
         * 每步的最短路径就等于要它走的方向；真卡住了还会退一步换方向再绕一次。
         */
        const SERVO_CORE = `
# ============================================================
#  舵机转到指定角度  —— 由「数据测试」扩展自动生成
#
#  三种舵机，驱动函数各不相同，积木第一个下拉选类型：
#    数字舵机 9520 / 9528   servo.SetMagneticServoDegreeSpeed(端口, 角度, 速度)
#                           IIC 磁编码，0~359 度，能读回当前角度
#    小型舵机 9524          servo.SetSeeringEngineTime(端口, 角度, 毫秒)
#                           0~270 度，360 = 释放（没有速度参数，只能给时间）
#    180 度舵机             servo.SetServoTime(端口, 角度, 毫秒)
#                           0~180 度，220 = 释放（同上，只能给时间）
#
#  「等它转到位」：
#    数字舵机  轮询 servo.GetMagneticServoDegree(端口)，真到位才往下走，
#              带堵转 / 超时保护，机构挡住也不会把程序卡死
#    另外两种  读不到角度，按额定 0.16 秒 / 60 度 算出行程时间后等这么久
#
#  数字舵机的「转向」：
#    控制器下发的是「目标角度 + 时间」，方向由舵机自己按最短路径选。
#    一步跨太远（尤其跨 0 度）时它会从另一侧绕，撞上限位就卡死。
#    所以这里拆成每步不超过 90 度，并按选的方向走；卡住了会退一步再绕。
# ============================================================

_SERVO_TICK = 0.02          # 轮询间隔（秒）
_SERVO_TIMEOUT = 15.0       # 最多等多少秒
_SERVO_TOL = 2              # 差 2 度以内算到位（官方堵转判据也用 2 度）
_SERVO_STALL = 0.3          # 多久没动算堵转（秒）

_SERVO_DIGITAL = 0          # 数字舵机 9520 / 9528
_SERVO_SMALL = 1            # 小型舵机 9524
_SERVO_180 = 2              # 180 度舵机

_SERVO_MAX = [359, 270, 180]        # 每种舵机允许的最大角度
_SERVO_FREE = [360, 360, 220]       # 释放角度（数字舵机没有释放角，占位）
_SERVO_MS60 = 160                   # 模拟舵机额定 0.16 秒 / 60 度
_SERVO_STEP = 90                    # 数字舵机每步最多转多少度（防止从另一侧绕远路）

# 每个端口上一次指令的角度：模拟舵机读不到当前角度，只能靠这个估行程
_SERVO_LAST = [135, 135, 135, 135, 135, 135, 135, 135]


def _servo_beep():
    # 双短声：和平台其它积木「动作没成功」的提示一致
    for _i in range(2):
        rcu.SetInBeep(1)
        rcu.SetWaitForTime(0.05)
        rcu.SetInBeep(0)
        rcu.SetWaitForTime(0.05)


def _servo_diff(a, b):
    # 角度是圆的：350 度和 10 度只差 20 度，不能直接相减
    d = (a - b) % 360
    if d > 180:
        d = 360 - d
    return d


def _servo_fix(kind, angle):
    # 越界角度按上限截断，免得机构顶到限位；释放角度原样放过
    if kind == _SERVO_DIGITAL:
        return angle % 360
    if angle == _SERVO_FREE[kind]:
        return angle
    if angle < 0:
        angle = 0
    if angle > _SERVO_MAX[kind]:
        angle = _SERVO_MAX[kind]
    return angle


def _servo_ms(port, angle, speed):
    # 模拟舵机没有速度参数，只能给「转多久」：
    # 按额定 0.16 秒 / 60 度 折算，转得越远、速度越慢，时间越长
    last = _SERVO_LAST[port - 1]
    d = angle - last
    if d < 0:
        d = -d
    if d < 3:
        d = 3
    ms = int(d * _SERVO_MS60 * 100 / (60 * speed))
    if ms < 30:
        ms = 30
    if ms > 5000:
        ms = 5000
    _SERVO_LAST[port - 1] = angle
    return ms


def _servo_wait_degree(port, angle):
    # 数字舵机：真等它转到角度（带堵转 / 超时保护）
    max_n = int(_SERVO_TIMEOUT / _SERVO_TICK)
    stall_max = int(_SERVO_STALL / _SERVO_TICK)
    stall_n = 0
    n = 0
    last = servo.GetMagneticServoDegree(port)
    while n < max_n:
        rcu.SetWaitForTime(_SERVO_TICK)
        n = n + 1
        cur = servo.GetMagneticServoDegree(port)
        if _servo_diff(cur, angle) <= _SERVO_TOL:
            return True
        stall_n = stall_n + 1
        if stall_n >= stall_max:
            if _servo_diff(cur, last) <= _SERVO_TOL:
                return False        # 卡住了：被机构挡住 / 舵机线没插上
            last = cur
            stall_n = 0
    return False                    # 超时


def _servo_norm(a):
    # 角度收进 0~359。C 里负数取模还是负数，这里兜一下
    a = a % 360
    if a < 0:
        a = a + 360
    return a


def _servo_dir_pick(port, target, direction):
    # 返回 1 = 正转（角度变大），2 = 反转（角度变小）
    if direction == 1:
        return 1
    if direction == 2:
        return 2
    # 自动：哪边近走哪边
    cur = _servo_norm(servo.GetMagneticServoDegree(port))
    if _servo_norm(target - cur) <= 180:
        return 1
    return 2


def _servo_move(port, target, speed, direction, wait):
    # 分步走，每步不超过 _SERVO_STEP 度。
    #
    # 为什么要拆步：控制器下发的是「目标角度 + 运动时间」，方向由舵机自己
    # 按最短路径选。一步跨得远（尤其是跨 0 度）时，它会从另一侧绕过去，
    # 那一侧要是正好顶着机构限位，就变成「往反方向转然后卡死」。
    # 拆成小步以后，每步的最短路径都等于我们要它走的方向。
    #
    # 顺带修掉控制器的一个毛病：它用 abs(目标 - 当前) 算运动时间，
    # 跨 0 度时会把 20 度当成 340 度，速度就完全不对了；拆步后每步都短，算得准。
    if int(wait) != 1:
        # 发完就继续的用法不看路径，一次下发最省事
        servo.SetMagneticServoDegreeSpeed(port, target, speed)
        return True
    cur = _servo_norm(servo.GetMagneticServoDegree(port))
    if direction == 1:
        left = _servo_norm(target - cur)
    else:
        left = _servo_norm(cur - target)
    if left == 0:
        return True
    while left > 0:
        step = left
        if step > _SERVO_STEP:
            step = _SERVO_STEP
        if direction == 1:
            cur = _servo_norm(cur + step)
        else:
            cur = _servo_norm(cur - step)
        servo.SetMagneticServoDegreeSpeed(port, cur, speed)
        if not _servo_wait_degree(port, cur):
            return False
        left = left - step
    return True


def _servo_rescue(port, target, speed, tried):
    # 堵转自救：刚才那个方向顶住了，先慢慢往「另一个方向」蹭 15 度把力卸掉，
    # 再按另一个方向绕到目标（这边不通，往往那边就通了）
    cur = _servo_norm(servo.GetMagneticServoDegree(port))
    if _servo_diff(cur, target) <= _SERVO_TOL:
        return True
    alt = 1
    if tried == 1:
        alt = 2
    back = _servo_norm(cur + 15)
    if alt == 2:
        back = _servo_norm(cur - 15)
    servo.SetMagneticServoDegreeSpeed(port, back, 40)
    rcu.SetWaitForTime(0.35)
    return _servo_move(port, target, speed, alt, 1)


def servo_angle(kind, port, angle, speed, direction, wait):
    # kind：0 数字舵机 9520/9528，1 小型舵机 9524，2 180 度舵机
    # port：数字舵机填 P1~P8；小型舵机 / 180 度舵机填通道 1~3
    #       （E6 是 P4~P6，M6 是 P3~P5，C6 是 P2~P4）
    # angle：数字 0~359；小型 0~270（360 释放）；180 度 0~180（220 释放）
    # speed：0~100。数字舵机直接下发给舵机；另外两种折算成转动时间
    # direction：0 自动（走最短的一边）1 正转（角度变大）2 反转（角度变小）
    #       只有数字舵机用得上，另外两种是普通舵机，方向由机械位置决定
    # wait = 1：等它转到位再往下走；0：发完命令立刻往下走
    # 返回 True = 已到位 / 没等；False = 堵转或超时（已双短声，只有数字舵机有）
    port = int(port)
    if port < 1:
        port = 1
    if port > 8:
        port = 8
    kind = int(kind)
    if kind < 0:
        kind = 0
    if kind > 2:
        kind = 2
    angle = _servo_fix(kind, int(angle))
    speed = int(speed)
    if speed <= 0:
        speed = 70
    if speed > 100:
        speed = 100

    if kind == _SERVO_DIGITAL:
        d = _servo_dir_pick(port, angle, int(direction))
        if _servo_move(port, angle, speed, d, wait):
            return True
        # 顶住了：退一步卸力，再换另一个方向绕一次
        if _servo_rescue(port, angle, speed, d):
            return True
        _servo_beep()
        return False

    if angle == _SERVO_FREE[kind]:
        # 释放：舵机失电，位置就不确定了，下次按中间位置估行程
        if kind == _SERVO_SMALL:
            servo.SetSeeringEngine(port, angle)
        else:
            servo.SetServo(port, angle)
        _SERVO_LAST[port - 1] = 135
        return True

    ms = _servo_ms(port, angle, speed)
    if kind == _SERVO_SMALL:
        servo.SetSeeringEngineTime(port, angle, ms)
    else:
        servo.SetServoTime(port, angle, ms)
    if int(wait) == 1:
        # 时间给短了舵机会满速跑过去，多留 60ms 余量
        rcu.SetWaitForTime(ms / 1000.0 + 0.06)
    return True


def servo_release(kind):
    # 释放所有舵机：输出扭矩消失，可以用手掰动机构
    #   数字舵机  SetMagneticServoMotor(端口, 0)   P1~P8
    #   小型舵机  SetSeeringEngine(端口, 360)      通道 1~3
    #   180 度舵机 SetServo(端口, 220)             通道 1~3
    kind = int(kind)
    if kind < 0:
        kind = 0
    if kind > 2:
        kind = 2
    if kind == _SERVO_DIGITAL:
        servo.SetMagneticServoMotor(1, 0)
        servo.SetMagneticServoMotor(2, 0)
        servo.SetMagneticServoMotor(3, 0)
        servo.SetMagneticServoMotor(4, 0)
        servo.SetMagneticServoMotor(5, 0)
        servo.SetMagneticServoMotor(6, 0)
        servo.SetMagneticServoMotor(7, 0)
        servo.SetMagneticServoMotor(8, 0)
        return True
    # 模拟舵机只有 3 个通道
    for i in range(1, 4):
        if kind == _SERVO_SMALL:
            servo.SetSeeringEngine(i, _SERVO_FREE[_SERVO_SMALL])
        else:
            servo.SetServo(i, _SERVO_FREE[_SERVO_180])
        # 松开后位置未知，下次转角度按中间位置估行程
        _SERVO_LAST[i - 1] = 135
    return True
`;

        return {
            Python: {
                block_ZBtSNzlYrFppaVxQtmWO: function (block) {
                    ScratchBlocks.Python.Import("servo");
                    ScratchBlocks.Python.Import("rcu");

                    // 释放也要按舵机类型走：三种舵机的释放指令不一样
                    // 老工程没有这个字段，缺省按数字舵机走，行为不变
                    const kind = block.getFieldValue("RELEASE_TYPE") || "0";

                    ScratchBlocks.Python.functionNames_["释放所有舵机"] =
                        SERVO_CORE;

                    return "servo_release(" + kind + ")\r\n";
                },
                block_vFKdnEQUZCVetfTBMaFH: function (block) {
                    ScratchBlocks.Python.Import("servo");
                    ScratchBlocks.Python.Import("rcu");

                    const ports = String(
                        block.getFieldValue("menu_KmTtvwKsxqccPDNHoIPt") ||
                            "12345678"
                    );

                    // 屏幕为 240(X) x 320(Y)，采用 2 列 x 4 行布局，可容纳 P1~P8
                    const layout = {
                        1: [0, 40],
                        2: [120, 40],
                        3: [0, 110],
                        4: [120, 110],
                        5: [0, 180],
                        6: [120, 180],
                        7: [0, 250],
                        8: [120, 250],
                    };

                    const draws = [];
                    for (let i = 1; i <= 8; i++) {
                        if (!ports.includes(String(i))) continue;
                        const [x, y] = layout[i];
                        draws.push(
                            `rcu.SetDisplayStringXY(${x}, ${y}, str("".join((str("".join(("P${i}：",str(servo.GetMagneticServoDegree(${i}))))),"   "))), 0x07FF, 0x0000, 0)`
                        );
                    }
                    if (draws.length === 0) draws.push("pass");

                    const initLines = [];
                    for (let i = 1; i <= 8; i++) {
                        initLines.push(`servo.SetMagneticServoMotor(${i}, 0)`);
                    }

                    const ind = (arr, n) =>
                        arr.map((l) => "    ".repeat(n) + l).join("\n");
                    const Py = ScratchBlocks.Python;

                    if (inPanel()) {
                        // 面板内：定义「每帧刷新」函数（只画一次，不循环），
                        // 并把初始化 + 注册语句交给任务体
                        const frameName = "_p_frame_angles_" + ports;
                        Py.functionNames_["面板-舵机角度刷新-" + ports] =
                            "\ndef " +
                            frameName +
                            "():\n" +
                            ind(draws, 1) +
                            "\n";

                        return (
                            initLines.map((l) => l + "\r\n").join("") +
                            "_p_live.append(" +
                            frameName +
                            ")\r\n"
                        );
                    }

                    // 面板外：保持原来的独立死循环显示方式
                    Py.functionNames_["显示舵机角度"] =
                        "\ndef show_angles():\n" +
                        ind(initLines, 1) +
                        "\n    while True:\n" +
                        ind(draws, 2) +
                        "\n";

                    return `show_angles()\r\n`;
                },
                block_MtKpWnQeRbXyZvLhJsDf: function (block) {
                    ScratchBlocks.Python.Import("motor");
                    ScratchBlocks.Python.Import("rcu");

                    const Py = ScratchBlocks.Python;
                    const ind = (arr, n) =>
                        arr.map((l) => "    ".repeat(n) + l).join("\n");

                    const reset = [
                        "motor.SetMotorCode(1)",
                        "motor.SetMotorCode(2)",
                        "motor.SetMotorCode(3)",
                        "motor.SetMotorCode(4)",
                    ];
                    // 数值位数变短时必须补空格盖掉上一次的高位数字，否则屏幕上会残留
                    // 旧数字（例：1500 -> 0 残留成「0500」），看起来就像数据不对。
                    // x=0 的两列右边空间充足，补 8 个空格；
                    // x=180 的两列右边紧贴屏幕边缘(240px)，超出部分本来就被裁掉，
                    // 保持原来的 3 个空格即可。
                    const PAD_L = "        "; // x=0 用，8 个空格
                    const PAD_R = "   "; // x=180 用，3 个空格
                    const draws = [
                        `rcu.SetDisplayStringXY(0, 40, str("".join((str("".join(("M1：",str(motor.GetMotorCode(1))))),"${PAD_L}"))), 0x07FF, 0x0000, 0)`,
                        `rcu.SetDisplayStringXY(180, 40, str("".join((str("".join(("M2：",str(motor.GetMotorCode(2))))),"${PAD_R}"))), 0x07FF, 0x0000, 0)`,
                        `rcu.SetDisplayStringXY(0, 240, str("".join((str("".join(("M3：",str(motor.GetMotorCode(3))))),"${PAD_L}"))), 0x07FF, 0x0000, 0)`,
                        `rcu.SetDisplayStringXY(180, 240, str("".join((str("".join(("M4：",str(motor.GetMotorCode(4))))),"${PAD_R}"))), 0x07FF, 0x0000, 0)`,
                    ];

                    // 平均值那一行原先完全没有补空格，是残留最明显的一行，补 8 个空格
                    const avgDraw = (varName) =>
                        'rcu.SetDisplayStringXY(0, 140, str("".join(("M1M2平均：", str(' +
                        varName +
                        '), "' +
                        PAD_L +
                        '"))), 0xFFE0, 0x0000, 0)';

                    if (inPanel()) {
                        // 面板内：定义「每帧刷新」函数，初始化 + 注册交给任务体
                        Py.functionNames_["面板-马达编码刷新"] =
                            "\ndef _p_frame_motor_code():\n" +
                            "    if rcu.GetLeftButton():\n" +
                            ind(reset, 2) +
                            "\n    _p_avg = int((motor.GetMotorCode(1) + motor.GetMotorCode(2)) / 2)\n" +
                            ind(draws, 1) +
                            "\n    " +
                            avgDraw("_p_avg") +
                            "\n";

                        return (
                            reset.map((l) => l + "\r\n").join("") +
                            "_p_live.append(_p_frame_motor_code)\r\n"
                        );
                    }

                    // 面板外：保持原来的独立死循环显示方式
                    Py.functionNames_["显示马达编码值"] =
                        "\ndef show_motor_code():\n" +
                        ind(reset, 1) +
                        "\n    while True:\n" +
                        "        if rcu.GetLeftButton():\n" +
                        ind(reset, 3) +
                        "\n        avg = int((motor.GetMotorCode(1) + motor.GetMotorCode(2)) / 2)\n" +
                        ind(draws, 2) +
                        "\n        " +
                        avgDraw("avg") +
                        "\n" +
                        "        rcu.SetWaitForTime(0.1)\n";

                    return `show_motor_code()\r\n`;
                },
                block_TnPvQmWsXrZkLdBfJhGc: function (block) {
                    ScratchBlocks.Python.Import("rcu");

                    const Py = ScratchBlocks.Python;

                    // ---- 按控制器选布局 ----
                    // M6      320 x 240 横屏 -> 6 格，3 列 x 2 行（每格接近正方形）
                    // E6/E7   240 x 320 竖屏 -> 8 格，2 列 x 4 行
                    const devSel = String(block.getFieldValue("PANEL_DEV") || "0");
                    let isM6;
                    if (devSel === "1") isM6 = true;
                    else if (devSel === "2") isM6 = false;
                    else
                        isM6 =
                            TeStQmZxNvRbLhJdWkCpBlock._detectDevice() === "M6";

                    const SW = isM6 ? 320 : 240; // 屏宽
                    const SH = isM6 ? 240 : 320; // 屏高
                    const N = isM6 ? 6 : 8; // 任务格数
                    const COLS = isM6 ? 3 : 2;
                    const ROWS = isM6 ? 2 : 4;
                    const TITLE_H = 30; // 顶部标题栏高度
                    const CW = Math.floor(SW / COLS); // 单格宽
                    const CH = Math.floor((SH - TITLE_H) / ROWS); // 单格高

                    // 实测：y 较小的一端是屏幕上方（M6 与 E6 一致）。
                    // PANEL_DIR = "2"（默认）-> 任务1 排在上方；"1" -> 任务1 排在下方。
                    // 逻辑沿用原坐标，只把下拉标签改正，已保存的项目视觉不会跳变。
                    const firstAtTop =
                        String(block.getFieldValue("PANEL_DIR") || "2") === "2";

                    // 这块屏是 8x16 的 ASCII / 16x16 的中文，用来算居中偏移
                    const textW = function (s) {
                        let w = 0;
                        for (let k = 0; k < s.length; k++) {
                            w += s.charCodeAt(k) > 127 ? 16 : 8;
                        }
                        return w;
                    };

                    const centers = []; // 格子中心（触摸判定用）
                    const texts = []; // 文字左下角（绘制用）
                    const rects = []; // 格子矩形 [x, y, 宽, 高]
                    const names = [];
                    const edgeC = [];
                    const textC = [];
                    for (let i = 0; i < N; i++) {
                        const col = i % COLS;
                        const rowRaw = Math.floor(i / COLS);
                        const row = firstAtTop ? rowRaw : ROWS - 1 - rowRaw;
                        centers.push([
                            col * CW + Math.floor(CW / 2),
                            row * CH + Math.floor(CH / 2),
                        ]);
                        // 每格内缩 2px，留出格间缝隙
                        rects.push([col * CW + 2, row * CH + 2, CW - 4, CH - 4]);
                        const last = i === N - 1;
                        const label = last
                            ? "任务" + N + " 全部"
                            : "任务" + (i + 1);
                        names.push(label);
                        texts.push([
                            col * CW + Math.floor((CW - textW(label)) / 2),
                            row * CH + Math.floor((CH - 16) / 2),
                        ]);
                        // 最后一格是「全部执行」，用绿色区分
                        edgeC.push(last ? "0x07E0" : "0x4208");
                        textC.push(last ? "0x07E0" : "0xFFFF");
                    }

                    // N 个子堆栈 -> N 个任务函数（SUBSTACK、SUBSTACK2 ...）
                    // 生成期间抬高 panelDepth：显示类积木会输出「每帧刷新」形式
                    const bodies = [];
                    for (let i = 1; i <= N; i++) {
                        const inputName = i === 1 ? "SUBSTACK" : "SUBSTACK" + i;
                        panelDepth++;
                        let body = Py.statementToCode(block, inputName);
                        panelDepth--;
                        if (!body || !body.trim()) body = Py.INDENT + "pass\n";
                        bodies.push(Py.addIndentation(body));
                    }
                    // 任务函数内若用到变量，需要 global 声明（与自定义积木一致）
                    // 注意：Globals() 自身已带一层缩进，这里再补一层，
                    // 并去掉 def 行尾残留的空白
                    const globalsRaw = Py.Globals();
                    const globalsLine = globalsRaw
                        ? Py.addIndentation(globalsRaw).replace(
                              /^[ \t]*\n/,
                              "\n"
                          )
                        : "";

                    const taskDefs = bodies.map(function (body, idx) {
                        return (
                            "    def _p_task" +
                            (idx + 1) +
                            "():" +
                            globalsLine +
                            "\n" +
                            body
                        );
                    });

                    const num = function (arr) {
                        return (
                            "[" +
                            arr
                                .map(function (v) {
                                    return Array.isArray(v)
                                        ? "(" + v.join(", ") + ")"
                                        : v;
                                })
                                .join(", ") +
                            "]"
                        );
                    };
                    const quoted = function (arr) {
                        return (
                            "[" +
                            arr
                                .map(function (s) {
                                    return '"' + s + '"';
                                })
                                .join(", ") +
                            "]"
                        );
                    };

                    const I = "    "; // task_panel 函数体的一层缩进
                    const L = [];
                    L.push(I + "_p_centers = " + num(centers));
                    L.push(I + "_p_texts = " + num(texts));
                    L.push(I + "_p_rects = " + num(rects));
                    L.push(I + "_p_names = " + quoted(names));
                    L.push(I + "_p_ec = " + num(edgeC));
                    L.push(I + "_p_tc = " + num(textC));
                    L.push(I + "_p_n = " + N);
                    // _p_live = 本次选中的任务注册的「每帧刷新」函数列表
                    L.push(I + "_p_live = []");
                    L.push("");
                    L.push(I + "def _p_draw_panel():");
                    L.push(I + "    rcu.SetLCDClear(0x0000)");
                    L.push(I + "    for _p_i in range(_p_n):");
                    L.push(I + "        _p_r = _p_rects[_p_i]");
                    L.push(
                        I +
                            "        rcu.SetLCDRectangle2(_p_r[0], _p_r[1], _p_r[2], _p_r[3], 1, _p_ec[_p_i])"
                    );
                    L.push(
                        I +
                            "        rcu.SetDisplayStringXY(_p_texts[_p_i][0], _p_texts[_p_i][1], _p_names[_p_i], _p_tc[_p_i], 0x0000, 0)"
                    );
                    // 顶部标题栏：一条分隔线 + 标题 + 操作提示
                    L.push(
                        I +
                            "    rcu.SetLCDRectangle2(0, " +
                            (SH - TITLE_H) +
                            ", " +
                            (SW - 2) +
                            ", 1, 1, 0x4208)"
                    );
                    L.push(
                        I +
                            "    rcu.SetDisplayStringXY(8, " +
                            (SH - TITLE_H + 10) +
                            ', "任务面板", 0x07FF, 0x0000, 0)'
                    );
                    L.push(
                        I +
                            "    rcu.SetDisplayStringXY(" +
                            (SW - 72) +
                            ", " +
                            (SH - TITLE_H + 10) +
                            ', "点击执行", 0x8410, 0x0000, 0)'
                    );
                    L.push("");
                    L.push(I + "_p_draw_panel()");
                    L.push(I + "while True:");
                    L.push(I + "    if rcu.GetTouchScreen():");
                    L.push(I + "        _p_x = rcu.GetTouchScreenX()");
                    L.push(I + "        _p_y = rcu.GetTouchScreenY()");
                    L.push(I + "        while rcu.GetTouchScreen():");
                    L.push(I + "            rcu.SetWaitForTime(0.05)");
                    // 找最近的格子
                    L.push(I + "        _p_sel = 0");
                    L.push(I + "        _p_best = 99999");
                    L.push(I + "        for _p_i in range(_p_n):");
                    L.push(
                        I +
                            "            _p_d = abs(_p_x - _p_centers[_p_i][0]) + abs(_p_y - _p_centers[_p_i][1])"
                    );
                    L.push(I + "            if _p_d < _p_best:");
                    L.push(I + "                _p_best = _p_d");
                    L.push(I + "                _p_sel = _p_i + 1");
                    L.push(I + "        _p_live = []");
                    L.push(I + "        rcu.SetLCDClear(0x0000)");
                    L.push(I + "        if _p_sel == _p_n:");
                    for (let i = 1; i <= N; i++) {
                        L.push(I + "            _p_task" + i + "()");
                    }
                    for (let i = 1; i < N; i++) {
                        L.push(I + "        elif _p_sel == " + i + ":");
                        L.push(I + "            _p_task" + i + "()");
                    }
                    // 任务注册了显示刷新函数 -> 屏幕交给它，只显示它自己的界面，
                    // 不再画任务格、也不再响应触摸（需要换任务请复位重跑）
                    L.push(I + "        if len(_p_live) > 0:");
                    L.push(I + "            while True:");
                    L.push(I + "                for _p_f in _p_live:");
                    L.push(I + "                    _p_f()");
                    L.push(I + "                rcu.SetWaitForTime(0.05)");
                    L.push(I + "        else:");
                    L.push(I + "            _p_draw_panel()");
                    L.push(I + "    rcu.SetWaitForTime(0.05)");

                    Py.functionNames_["任务面板"] =
                        "\ndef task_panel():\n" +
                        taskDefs.join("\n") +
                        "\n" +
                        L.join("\n") +
                        "\n";

                    return `task_panel()\r\n`;
                },
                block_SiteLearnQzXvBnMkLpRt: function (block) {
                    ScratchBlocks.Python.Import("rcu");
                    ScratchBlocks.Python.Import("sensor");
                    ScratchBlocks.Python.Import("trace");

                    const Py = ScratchBlocks.Python;

                    // 0 = 自动（读 E007）  4 = 4 光电  7 = 循迹卡
                    const mode = String(block.getFieldValue("SITE_MODE") || "0");
                    let secs = "";
                    try {
                        secs = Py.valueToCode(block, "SITE_SEC", 16);
                    } catch (e) {
                        secs = "";
                    }
                    if (!secs) secs = "8";

                    // 面板里跑：结果停在屏幕上等你看完再返回（否则面板会立刻重绘把它盖掉）
                    const hold = inPanel() ? "1" : "0";

                    Py.functionNames_["场地学习"] = SITE_CORE;

                    return "site_learn(" + mode + ", " + secs + ", " + hold + ")\r\n";
                },
                block_AutoTunePidQmZxNvRbLhJd: function (block) {
                    ScratchBlocks.Python.Import("rcu");
                    ScratchBlocks.Python.Import("sensor");
                    ScratchBlocks.Python.Import("trace");
                    ScratchBlocks.Python.Import("motor");
                    ScratchBlocks.Python.Import("math");

                    const Py = ScratchBlocks.Python;

                    let spd = "";
                    try {
                        spd = Py.valueToCode(block, "TUNE_SPD", 16);
                    } catch (e) {
                        spd = "";
                    }
                    if (!spd) spd = "40";

                    let amp = "";
                    try {
                        amp = Py.valueToCode(block, "TUNE_AMP", 16);
                    } catch (e) {
                        amp = "";
                    }
                    if (!amp) amp = "25";

                    let secs = "";
                    try {
                        secs = Py.valueToCode(block, "TUNE_SEC", 16);
                    } catch (e) {
                        secs = "";
                    }
                    if (!secs) secs = "6";

                    // 0 = 黑线  1 = 白线
                    const white = String(
                        block.getFieldValue("TUNE_COLOR") || "0"
                    );

                    // 屏高：M6 是 240，E6/E7 是 320，用来算结果显示的起始纵坐标
                    const sh =
                        TeStQmZxNvRbLhJdWkCpBlock._detectDevice() === "M6"
                            ? "240"
                            : "320";

                    // 面板里跑：结果停在屏幕上等你看完再返回
                    const hold = inPanel() ? "1" : "0";

                    Py.functionNames_["自动整定PID"] = TUNE_CORE;

                    return (
                        "autotune_pid(" +
                        spd +
                        ", " +
                        amp +
                        ", " +
                        secs +
                        ", " +
                        white +
                        ", " +
                        sh +
                        ", " +
                        hold +
                        ")\r\n"
                    );
                },
                block_ServoStateQmZxNvRbLhJd: function (block) {
                    ScratchBlocks.Python.Import("servo");

                    // 数字舵机的「上电复位」设定：舵机掉电重启后会自己跑到这里设的角度。
                    // 出厂默认是开启 + 180 度，8 路舵机一起启动时电流冲击把舵机拉重启，
                    // 它就会自己朝 180 度转，撞上机构限位卡死 —— 看起来就是「往反方向转」。
                    const port = block.getFieldValue("SERVO_PORT") || "1";
                    const on = block.getFieldValue("SERVO_STATE") || "0";
                    const spd = block.getFieldValue("SERVO_ST_SPEED") || "100";
                    const ang = block.getFieldValue("SERVO_ST_ANGLE") || "180";

                    return (
                        "servo.SetMagneticServoState(" +
                        port +
                        ", " +
                        on +
                        ", " +
                        spd +
                        ", " +
                        ang +
                        ")\r\n"
                    );
                },
                block_ServoAngleQmZxNvRbLhJdWk: function (block) {
                    ScratchBlocks.Python.Import("servo");
                    ScratchBlocks.Python.Import("rcu");

                    // 舵机类型：0 数字舵机(9520/9528) 1 小型舵机(9524) 2 180 度舵机
                    // 老工程没有这个字段，缺省按数字舵机走，行为不变
                    const kind = block.getFieldValue("SERVO_TYPE") || "0";
                    const port = block.getFieldValue("SERVO_PORT") || "1";
                    const speed = block.getFieldValue("SERVO_SPEED") || "70";
                    // 转向：0 自动(最短) 1 正转(角度变大) 2 反转(角度变小)
                    const dir = block.getFieldValue("SERVO_DIR") || "0";
                    const wait = block.getFieldValue("SERVO_WAIT") || "1";

                    let angle = "";
                    try {
                        angle = ScratchBlocks.Python.valueToCode(
                            block,
                            "SERVO_ANGLE",
                            16
                        );
                    } catch (e) {
                        angle = "";
                    }
                    if (!angle) angle = "90";

                    ScratchBlocks.Python.functionNames_["舵机转到角度"] = SERVO_CORE;

                    return (
                        "servo_angle(" +
                        kind +
                        ", " +
                        port +
                        ", " +
                        angle +
                        ", " +
                        speed +
                        ", " +
                        dir +
                        ", " +
                        wait +
                        ")\r\n"
                    );
                },
            },
        };
    }
    getInfo() {
        return {
            id: "TeStQmZxNvRbLhJdWkCp",
            name: "数据测试",
            color1: "#006eff",
            color2: "#0058cc",
            color3: "#0058cc",
            blockIconURI: this.imgs.blockIcon["TEST"],
            menuIconURI: this.imgs.menuIcon["TEST"],
            supportDevice: ["E6", "E7", "M6"],
            blocks: [
                {
                    opcode: "block_ZBtSNzlYrFppaVxQtmWO",
                    blockType: "command",
                    text: "释放所有 [RELEASE_TYPE]",
                    arguments: {
                        RELEASE_TYPE: {
                            type: ArgumentType.STRING,
                            menu: "menu_servo_type",
                            defaultValue: "0",
                        },
                    },
                },
                {
                    opcode: "block_vFKdnEQUZCVetfTBMaFH",
                    blockType: "command",
                    text: "显示舵机角度 [menu_KmTtvwKsxqccPDNHoIPt]",
                    arguments: {
                        menu_KmTtvwKsxqccPDNHoIPt: {
                            type: ArgumentType.STRING,
                            menu: "menu_KmTtvwKsxqccPDNHoIPt",
                            defaultValue: "12345678",
                        },
                    },
                },
                {
                    opcode: "block_TnPvQmWsXrZkLdBfJhGc",
                    blockType: BlockType.CONDITIONAL,
                    // 固定 8 个分支槽：M6 上只用前 6 个。
                    // 不按设备动态改 branchCount，是为了同一份项目在两种控制器
                    // 之间切换时不会丢掉第 7、8 槽里已经写好的积木。
                    branchCount: 8,
                    isTerminal: true,
                    text: (function () {
                        const isM6 =
                            TeStQmZxNvRbLhJdWkCpBlock._detectDevice() === "M6";
                        const n = isM6 ? 6 : 8;
                        const arr = [
                            "任务面板 [PANEL_DEV] [PANEL_DIR] · 任务1",
                        ];
                        for (let i = 2; i <= 8; i++) {
                            if (i === n) {
                                arr.push("任务" + i + " · 全部执行");
                            } else if (i > n) {
                                arr.push("任务" + i + " · 当前控制器不使用");
                            } else {
                                arr.push("任务" + i);
                            }
                        }
                        arr.push(
                            "点击任务格执行；最后一格按顺序执行前面所有任务，带显示积木的任务会独占屏幕"
                        );
                        return arr;
                    })(),
                    arguments: {
                        PANEL_DEV: {
                            type: ArgumentType.STRING,
                            menu: "menu_panel_dev",
                            defaultValue: "0",
                        },
                        PANEL_DIR: {
                            type: ArgumentType.STRING,
                            menu: "menu_panel_dir",
                            defaultValue: "2",
                        },
                    },
                },
                {
                    opcode: "block_MtKpWnQeRbXyZvLhJsDf",
                    blockType: "command",
                    text: "显示马达编码值",
                },
                {
                    opcode: "block_SiteLearnQzXvBnMkLpRt",
                    blockType: "command",
                    text: "场地学习 [SITE_MODE] 扫描 [SITE_SEC] 秒",
                    arguments: {
                        SITE_MODE: {
                            type: ArgumentType.STRING,
                            menu: "menu_site_mode",
                            defaultValue: "0",
                        },
                        SITE_SEC: {
                            type: ArgumentType.NUMBER,
                            defaultValue: "8",
                        },
                    },
                },
                {
                    opcode: "block_AutoTunePidQmZxNvRbLhJd",
                    blockType: "command",
                    text: "自动整定PID [TUNE_COLOR] 速度 [TUNE_SPD] 振幅 [TUNE_AMP] 最长 [TUNE_SEC] 秒",
                    arguments: {
                        TUNE_COLOR: {
                            type: ArgumentType.STRING,
                            menu: "menu_tune_color",
                            defaultValue: "0",
                        },
                        TUNE_SPD: {
                            type: ArgumentType.NUMBER,
                            defaultValue: "40",
                        },
                        TUNE_AMP: {
                            type: ArgumentType.NUMBER,
                            defaultValue: "25",
                        },
                        TUNE_SEC: {
                            type: ArgumentType.NUMBER,
                            defaultValue: "6",
                        },
                    },
                },
                {
                    opcode: "block_ServoStateQmZxNvRbLhJd",
                    blockType: "command",
                    text: "数字舵机 [SERVO_PORT] 上电 [SERVO_STATE] 速度 [SERVO_ST_SPEED] 角度 [SERVO_ST_ANGLE]",
                    arguments: {
                        SERVO_PORT: {
                            type: ArgumentType.STRING,
                            menu: "menu_servo_port",
                            defaultValue: "1",
                        },
                        SERVO_STATE: {
                            type: ArgumentType.STRING,
                            menu: "menu_servo_state",
                            defaultValue: "0",
                        },
                        SERVO_ST_SPEED: {
                            type: ArgumentType.NUMBER,
                            defaultValue: "100",
                        },
                        SERVO_ST_ANGLE: {
                            type: ArgumentType.NUMBER,
                            defaultValue: "180",
                        },
                    },
                },
                {
                    opcode: "block_ServoAngleQmZxNvRbLhJdWk",
                    blockType: "command",
                    text: "[SERVO_TYPE] [SERVO_PORT] 转到 [SERVO_ANGLE] 度 速度 [SERVO_SPEED] [SERVO_DIR] [SERVO_WAIT]",
                    arguments: {
                        SERVO_TYPE: {
                            type: ArgumentType.STRING,
                            menu: "menu_servo_type",
                            defaultValue: "0",
                        },
                        SERVO_PORT: {
                            type: ArgumentType.STRING,
                            menu: "menu_servo_port",
                            defaultValue: "1",
                        },
                        SERVO_ANGLE: {
                            type: ArgumentType.NUMBER,
                            defaultValue: "90",
                        },
                        SERVO_SPEED: {
                            type: ArgumentType.STRING,
                            menu: "menu_servo_speed",
                            defaultValue: "70",
                        },
                        SERVO_DIR: {
                            type: ArgumentType.STRING,
                            menu: "menu_servo_dir",
                            defaultValue: "0",
                        },
                        SERVO_WAIT: {
                            type: ArgumentType.STRING,
                            menu: "menu_servo_wait",
                            defaultValue: "1",
                        },
                    },
                },
            ],
            menus: {
                menu_KmTtvwKsxqccPDNHoIPt: "menu_KmTtvwKsxqccPDNHoIPt",
                menu_panel_dev: "menu_panel_dev",
                menu_panel_dir: "menu_panel_dir",
                menu_site_mode: "menu_site_mode",
                menu_tune_color: "menu_tune_color",
                menu_servo_type: "menu_servo_type",
                menu_servo_port: "menu_servo_port",
                menu_servo_dir: "menu_servo_dir",
                menu_servo_state: "menu_servo_state",
                menu_servo_speed: "menu_servo_speed",
                menu_servo_wait: "menu_servo_wait",
            },
        };
    }

    menu_KmTtvwKsxqccPDNHoIPt() {
        return [
            {
                text: "P1",
                value: "1",
            },
            {
                text: "P2",
                value: "2",
            },
            {
                text: "P3",
                value: "3",
            },
            {
                text: "P4",
                value: "4",
            },
            {
                text: "P5",
                value: "5",
            },
            {
                text: "P6",
                value: "6",
            },
            {
                text: "P7",
                value: "7",
            },
            {
                text: "P8",
                value: "8",
            },
            {
                text: "全部",
                value: "12345678",
            },
        ];
    }

    menu_panel_dev() {
        return [
            {
                text: "自动",
                value: "0",
            },
            {
                text: "M6 · 6格",
                value: "1",
            },
            {
                text: "E6 · 8格",
                value: "2",
            },
        ];
    }

    menu_panel_dir() {
        return [
            {
                text: "任务1在上方",
                value: "2",
            },
            {
                text: "任务1在下方",
                value: "1",
            },
        ];
    }

    menu_site_mode() {
        return [
            {
                text: "自动识别",
                value: "0",
            },
            {
                text: "4 光电",
                value: "4",
            },
            {
                text: "循迹卡",
                value: "7",
            },
        ];
    }

    menu_tune_color() {
        return [
            {
                text: "黑线",
                value: "0",
            },
            {
                text: "白线",
                value: "1",
            },
        ];
    }

    // 三种舵机的驱动函数不同，选错类型舵机不动（数字舵机走 IIC 指令集，
    // 小型舵机 / 180 度舵机走 PWM 通道），所以放在积木最前面显眼的位置
    menu_servo_type() {
        return [
            {
                text: "数字舵机 9520/9528",
                value: "0",
            },
            {
                text: "小型舵机 9524",
                value: "1",
            },
            {
                text: "180°舵机",
                value: "2",
            },
        ];
    }

    menu_servo_port() {
        return [
            {
                text: "P1",
                value: "1",
            },
            {
                text: "P2",
                value: "2",
            },
            {
                text: "P3",
                value: "3",
            },
            {
                text: "P4",
                value: "4",
            },
            {
                text: "P5",
                value: "5",
            },
            {
                text: "P6",
                value: "6",
            },
            {
                text: "P7",
                value: "7",
            },
            {
                text: "P8",
                value: "8",
            },
        ];
    }

    // 数字舵机按最短路径自己选方向，跨 0 度时容易从另一侧绕到限位上。
    // 选「正转 / 反转」就分步往那个方向走，绕不过去
    menu_servo_dir() {
        return [
            {
                text: "自动",
                value: "0",
            },
            {
                text: "正转",
                value: "1",
            },
            {
                text: "反转",
                value: "2",
            },
        ];
    }

    // 舵机掉电重启后要不要自己跑回某个角度。出厂是「开启 + 180 度」，
    // 多路舵机同时启动、电流被拉低时舵机会重启，然后自己朝 180 度转
    menu_servo_state() {
        return [
            {
                text: "不复位",
                value: "0",
            },
            {
                text: "复位到",
                value: "1",
            },
        ];
    }

    // 速度 0~100：数字舵机满速就是 100，官方例程基本都用 100
    menu_servo_speed() {
        return [
            {
                text: "慢",
                value: "40",
            },
            {
                text: "中",
                value: "70",
            },
            {
                text: "快",
                value: "100",
            },
        ];
    }

    menu_servo_wait() {
        return [
            {
                text: "等它转到位",
                value: "1",
            },
            {
                text: "发完就继续",
                value: "0",
            },
        ];
    }

    block_xWknoQCrmKNXfagDMbhD(args) {}
    block_SDOoSPfptMHWVQfTGqXo(args) {}
    block_FjInpFeJYPtLtZVDyiWP(args) {}
    block_ZBtSNzlYrFppaVxQtmWO(args) {}
    block_vFKdnEQUZCVetfTBMaFH(args) {}
    block_MtKpWnQeRbXyZvLhJsDf(args) {}
    block_TnPvQmWsXrZkLdBfJhGc(args) {}
    block_SiteLearnQzXvBnMkLpRt(args) {}
    block_AutoTunePidQmZxNvRbLhJd(args) {}
    block_ServoAngleQmZxNvRbLhJdWk(args) {}
    block_ServoStateQmZxNvRbLhJd(args) {}
    block_krwEtftxigXHZOKzoyHA(args) {}
}
(function () {
    return {
        TeStQmZxNvRbLhJdWkCp: TeStQmZxNvRbLhJdWkCpBlock,
    };
})();
