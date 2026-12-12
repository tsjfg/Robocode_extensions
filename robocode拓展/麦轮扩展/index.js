const { ArgumentType, BlockType, ScratchBlocks, formatMessage, send } =
    window.Scratch;

class MecanumWheelExt26ZBlock {
    constructor(runtime) {
        this.runtime = runtime;
    }

    static _generateCode() {
        return {
            Python: {
                block_mcInit3QzXpKmWn: function (block) {
                    ScratchBlocks.Python.Import("rcu");
                    ScratchBlocks.Python.Import("motor");
                    ScratchBlocks.Python.Import("math");
                    ScratchBlocks.Python.Import("time");
                    ScratchBlocks.Python.Import("trace");

                    const Py = ScratchBlocks.Python;
                    const d = Py.valueToCode(block, "d", 16) || "6";
                    const b = Py.valueToCode(block, "b", 16) || "12";
                    const c = block.getFieldValue("c") || "0";

                    Py.definition_variables["mc_wheel_r"] = "mc_wheel_r = 3.0";
                    Py.definition_variables["mc_wheel_b"] = "mc_wheel_b = 12.0";
                    Py.definition_variables["mc_enc_lines"] = "mc_enc_lines = 360";
                    Py.definition_variables["mc_turn_k"] = "mc_turn_k = 1.0";
                    Py.definition_variables["mc_ppc"] = "mc_ppc = 19.1";
                    Py.definition_variables["mc_turn_c"] = "mc_turn_c = 0.105";
                    Py.definition_variables["mc_min_spd"] = "mc_min_spd = 10";
                    Py.definition_variables["mc_wheel_dir"] = "mc_wheel_dir = [1, 1, 1, 1]";
                    Py.definition_variables["mc_inv"] = "mc_inv = 1";
                    Py.definition_variables["mc_port"] = "mc_port = 1";
                    Py.definition_variables["mc_lasterr"] = "mc_lasterr = 0.0";
                    Py.definition_variables["mc_lastdir"] = "mc_lastdir = 0.0";
                    Py.definition_variables["mc_kp"] = "mc_kp = 8.0";
                    Py.definition_variables["mc_kd"] = "mc_kd = 3.0";
                    Py.definition_variables["mc_last_v"] = "mc_last_v = 0";
                    Py.definition_variables["mc_lvl_cache"] = "mc_lvl_cache = -1";
                    Py.definition_variables["mc_junc_last"] = "mc_junc_last = 0";
                    Py.definition_variables["mc_junc_edge"] = "mc_junc_edge = 1";
                    Py.definition_variables["mc_junc_hold"] = "mc_junc_hold = 3";
                    Py.definition_variables["mc_junc_max"] = "mc_junc_max = 20.0";
                    Py.definition_variables["mc_junc_stall"] = "mc_junc_stall = 3.0";

                    Py.functionNames_["麦轮底盘运行时"] = `
# ============================================================
#  麦轮底盘运行时
#
#  轮号：1 = 左前 FL，2 = 右前 FR，3 = 左后 BL，4 = 右后 BR
#  麦轮公式：FL/BR = v(sinθ+cosθ)，FR/BL = v(cosθ-sinθ)
#
#  方向约定（和「PID巡线」扩展保持一致）：
#    转角度  正 = 右转（顺时针）
#    走距离  速度正 = 前进
#    横移    速度正 = 向右
#
#  循迹卡接 P1，用 trace.GetTraceV2I2C(P1, 9) 一次读回 8 路状态位图，
#  比每路发一次 I2C 快得多（巡线一拍 10ms，慢一点就跟不上）。
#
#  ★ 距离闭环只看四轮编码绝对值的平均，再乘方向系数 kd：
#    直行/横移 kd=1，斜走 kd=2（只有两个轮子转，平均只有位移的一半）。
# ============================================================

def mc_setup(d, b, inv):
    # d = 轮直径 cm（60mm 的轮子填 6），内部换算半径
    # b = 轮距 cm（左右轮中心距）
    # inv = 线色，0 白线 / 1 黑线（全平台统一；只在整排读不出线时兜底用）
    global mc_wheel_r, mc_wheel_b, mc_inv, mc_ppc, mc_turn_c
    global mc_lasterr, mc_lastdir
    mc_wheel_r = float(d) / 2.0
    mc_wheel_b = float(b)
    mc_inv = int(inv)
    if mc_wheel_r < 0.1:
        mc_wheel_r = 0.1
    if mc_wheel_b < 0.1:
        mc_wheel_b = 0.1
    mc_ppc = mc_enc_lines / (3.1415926 * 2.0 * mc_wheel_r)
    mc_turn_c = 3.1415926 * mc_wheel_b / 360.0 * mc_turn_k
    mc_lasterr = 0.0
    mc_lastdir = 0.0
    mc_stop()


def mc_set_turn(k):
    # 转向修正：100 = 按几何算，实际转少了调大（比如实际 80 度就填 112）
    global mc_turn_k, mc_turn_c
    mc_turn_k = float(k) / 100.0
    if mc_turn_k <= 0.0:
        mc_turn_k = 1.0
    mc_turn_c = 3.1415926 * mc_wheel_b / 360.0 * mc_turn_k


def mc_apply(i, spd):
    # 四舍五入而不是 int() 截断：sin(90) 算出来是 0.99999，
    # int(50 * -0.99999) = -49，另一个轮子 -50 —— 差 1 就会慢慢跑偏
    v = spd * mc_wheel_dir[i]
    if v >= 0:
        v = int(v + 0.5)
    else:
        v = -int(-v + 0.5)
    if v > 100:
        v = 100
    if v < -100:
        v = -100
    motor.SetMotor(i + 1, v)


def mc_set4(a, b, c, d):
    mc_apply(0, a)
    mc_apply(1, b)
    mc_apply(2, c)
    mc_apply(3, d)


def mc_stop():
    mc_set4(0, 0, 0, 0)


def mc_zero_code():
    motor.SetMotorCode(1)
    motor.SetMotorCode(2)
    motor.SetMotorCode(3)
    motor.SetMotorCode(4)


def mc_dist_cm():
    # 四轮编码绝对值的平均，换算成 cm（倒着走也是正数）
    if mc_ppc <= 0:
        return 0.0
    c1 = motor.GetMotorCode(1)
    c2 = motor.GetMotorCode(2)
    c3 = motor.GetMotorCode(3)
    c4 = motor.GetMotorCode(4)
    if c1 < 0:
        c1 = -c1
    if c2 < 0:
        c2 = -c2
    if c3 < 0:
        c3 = -c3
    if c4 < 0:
        c4 = -c4
    return (c1 + c2 + c3 + c4) / 4.0 / mc_ppc


def mc_dir_fix(a, b, c, d):
    global mc_wheel_dir
    mc_wheel_dir = [int(a), int(b), int(c), int(d)]


def mc_trace():
    # 一次读回 8 路状态位图（bit0 = 通道1）
    #   官方 mode 9 = 「通道状态值」；mode 20+ch 才是第 ch 路的模拟值
    return trace.GetTraceV2I2C(mc_port, 9)


def mc_lvl(v):
    # 压线电平：线上只占少数几路，按少数派投票，不用管卡是「1=看到黑」还是「1=看到白」
    #   判不出（整排一样，不在线上 / 压在路口）返回 -1
    c = 0
    i = 0
    while i < 7:
        if ((v >> i) & 1) == 1:
            c = c + 1
        i = i + 1
    if c == 0 or c == 7:
        return -1
    if c <= 3:
        return 1
    return 0


def mc_bit(v, ch):
    # 第 ch 路读到的是 1 还是 0
    return (v >> (ch - 1)) & 1


def mc_level_cached(v):
    # 压线电平（0 / 1），带缓存 —— 路口判定必须靠它。
    #   mc_lvl() 在「整排读数完全一致」时返回 -1，而路口正好就是这种情况
    #   （横线把 7 路全盖住），拿不到电平就没法判路口。
    #   更新规则和 PID巡线 的 trace_level() 一致：
    #     少数派 1~3 路读到 1 -> 电平 1
    #     多数派 5~6 路读到 1 -> 电平 0
    #     0 / 4 / 7 路判不出       -> 不更新，沿用上一次
    global mc_lvl_cache
    c = 0
    i = 0
    while i < 7:
        if ((v >> i) & 1) == 1:
            c = c + 1
        i = i + 1
    if c >= 1 and c <= 3:
        mc_lvl_cache = 1
    elif c >= 5 and c <= 6:
        mc_lvl_cache = 0
    if mc_lvl_cache < 0:
        # 开机还没判过：按线色兜底
        #   黑线(mc_inv=1) 按「1 = 压线」猜，白线(mc_inv=0) 按「0 = 压线」猜
        if mc_inv == 1:
            mc_lvl_cache = 1
        else:
            mc_lvl_cache = 0
    return mc_lvl_cache


def mc_junc(v, lv, jtype):
    # 是不是 jtype 这种路口：1 左 / 2 右 / 3 T
    #   判据和 PID巡线 的 junction_detect() 完全一致：
    #     1) 阵列正中心必须压线 —— 真路口是「横线 + 主线」同时存在；
    #        虚线段整体偏到一侧时最外侧虽然压线，但正中心是空的，不该停
    #     2) 要判的那一侧，最外连续 k 路必须都压线
    #     3) 另一侧不能「全压」—— 全压就是 T，不是单侧路口
    k = mc_junc_edge
    if k < 1:
        k = 1
    if k > 3:
        k = 3
    if mc_bit(v, 4) != lv:
        return 0
    if jtype == 1 or jtype == 3:
        i = 0
        while i < k:
            if mc_bit(v, i + 1) != lv:
                return 0
            i = i + 1
    if jtype == 2 or jtype == 3:
        i = 0
        while i < k:
            if mc_bit(v, 7 - i) != lv:
                return 0
            i = i + 1
    if jtype == 1:
        i = 0
        while i < k:
            if mc_bit(v, 7 - i) != lv:
                return 1
            i = i + 1
        return 0
    if jtype == 2:
        i = 0
        while i < k:
            if mc_bit(v, i + 1) != lv:
                return 1
            i = i + 1
        return 0
    return 1


def mc_any_junc(v, lv):
    # 三种路口里任意一种成立就算「正压在路口上」
    if mc_junc(v, lv, 1):
        return 1
    if mc_junc(v, lv, 2):
        return 1
    return mc_junc(v, lv, 3)


def mc_coef(angle):
    # 方向角 -> k1(FL/BR)、k2(FR/BL)、n1/n2（归一化到 ±1）、kd（平均弧长 -> 位移）
    #   用 pi/180 的精确值，0.01745 会让 sin(180) 算成 0.0006
    a = angle * 0.0174532925
    sa = math.sin(a)
    ca = math.cos(a)
    k1 = sa + ca
    k2 = ca - sa
    mx = k1
    if k2 > mx:
        mx = k2
    if -k1 > mx:
        mx = -k1
    if -k2 > mx:
        mx = -k2
    if mx < 0.001:
        return 0.0, 0.0, 0.0, 0.0, 0.0
    a1 = k1
    if a1 < 0:
        a1 = -a1
    a2 = k2
    if a2 < 0:
        a2 = -a2
    if a1 + a2 < 0.001:
        return 0.0, 0.0, 0.0, 0.0, 0.0
    return k1, k2, k1 / mx, k2 / mx, 2.0 * mx / (a1 + a2)


def mc_move(angle, speed, dist):
    # 闭环走 dist cm（正数），方向由 angle 定、前后由 speed 正负定
    #   梯形加减速 + 末段减速，避免冲过头
    if dist <= 0:
        return
    k1, k2, n1, n2, kd = mc_coef(angle)
    if kd <= 0.0:
        return
    ms = speed
    if ms < 0:
        ms = -ms
    if ms < 1:
        return
    s = 1 if speed >= 0 else -1
    mc_zero_code()
    st = mc_min_spd
    if st > ms:
        st = ms
    step = ms / 10.0
    if step < 1:
        step = 1
    guard = 3.0 + dist * 0.8
    t0 = time.time()
    while True:
        rcu.SetWaitForTime(0.01)
        if time.time() - t0 > guard:
            break
        d = mc_dist_cm() * kd
        if d >= dist:
            break
        remain = dist - d
        sc = 1.0
        if remain < 3.0:
            sc = remain / 3.0
            if sc < 0.3:
                sc = 0.3
        cs = int(st * sc)
        if cs < mc_min_spd and ms >= mc_min_spd:
            cs = mc_min_spd
        if st < ms:
            st = st + step
            if st > ms:
                st = ms
        mc_set4(s * cs * n1, s * cs * n2, s * cs * n2, s * cs * n1)
    mc_stop()


def mc_turn(angle, speed):
    # 原地转：正 = 右转（顺时针），和「PID巡线」的转角度同号
    if angle == 0:
        return
    a = angle
    s = 1
    if a < 0:
        a = -a
        s = -1
    if a > 360.0:
        a = 360.0
    td = a * mc_turn_c
    if td <= 0.0:
        return
    ms = speed
    if ms < 0:
        ms = -ms
    if ms < 1:
        return
    mc_zero_code()
    st = mc_min_spd
    if st > ms:
        st = ms
    step = ms / 10.0
    if step < 1:
        step = 1
    guard = 3.0 + a * 0.08
    t0 = time.time()
    while True:
        rcu.SetWaitForTime(0.01)
        if time.time() - t0 > guard:
            break
        d = mc_dist_cm()
        if d >= td:
            break
        remain = td - d
        sc = 1.0
        if remain < 0.2 * td:
            sc = remain / (0.2 * td)
            if sc < 0.3:
                sc = 0.3
        cs = int(st * sc)
        if cs < mc_min_spd and ms >= mc_min_spd:
            cs = mc_min_spd
        if st < ms:
            st = st + step
            if st > ms:
                st = ms
        # 右转：左轮反、右轮正
        mc_set4(-s * cs, s * cs, -s * cs, s * cs)
    mc_stop()


def mc_set_line(kp, kd):
    global mc_kp, mc_kd, mc_lasterr, mc_lastdir
    mc_kp = float(kp)
    mc_kd = float(kd)
    mc_lasterr = 0.0
    mc_lastdir = 0.0


def mc_line_err(v):
    # 7 路加权位置：S1..S7 -> -3..+3，0 = 正中（负 = 线在左边）
    #   整排读数完全一样时有两种情况，必须分开处理：
    #     a) 7 路全压线（路口横线）-> 用缓存电平算，重心正好落在正中 -> 直着过路口
    #     b) 7 路全不压线（冲出赛道）-> 按上次的方向给满偏，车还能拐回来
    #   以前一律按 (b) 处理，结果车一到路口就朝上次的方向猛拐 ——
    #   加了路口判定之后这个毛病会直接导致「停不到路口」，必须分开。
    global mc_lastdir
    lv = mc_lvl(v)
    if lv < 0:
        lv = mc_level_cached(v)
        c = 0
        i = 0
        while i < 7:
            if ((v >> i) & 1) == lv:
                c = c + 1
            i = i + 1
        if c == 0:
            return mc_lastdir * 3.5
    s = 0
    n = 0
    i = 1
    while i <= 7:
        if ((v >> (i - 1)) & 1) == lv:
            s = s + (i - 4)
            n = n + 1
        i = i + 1
    if n == 0:
        return mc_lastdir * 3.5
    e = float(s) / n
    if e > 0.2:
        mc_lastdir = 1.0
    elif e < -0.2:
        mc_lastdir = -1.0
    return e


def mc_line_step(speed):
    # 巡线一拍：7 路加权位置做误差，PD 输出叠加到左右两侧
    #   10ms 固定周期，kd 才稳
    #   本拍的 8 路位图存进 mc_last_v：路口判定要用同一拍的数据，
    #   再读一次 I2C 会让周期翻倍（10ms -> 20ms），KD 直接失准
    global mc_lasterr, mc_last_v
    rcu.SetWaitForTime(0.01)
    v = mc_trace()
    mc_last_v = v
    e = mc_line_err(v)
    out = mc_kp * e + mc_kd * (e - mc_lasterr)
    mc_lasterr = e
    # 限幅：转向不能把整台车的速度吃掉
    lim = speed * 0.8
    if lim < 0:
        lim = -lim
    if lim < 20:
        lim = 20
    if out > lim:
        out = lim
    if out < -lim:
        out = -lim
    # 线偏右（out > 0）-> 左轮快右轮慢 -> 右转把线找回来
    #   黑白线同号：mc_lvl 已经把「压线是 0 还是 1」判过了，这里不再反
    mc_set4(speed + out, speed - out, speed + out, speed - out)


def mc_line_dist(speed, dist):
    # 巡线走 dist cm：边巡边用编码器算距离，到点停
    global mc_lasterr, mc_lastdir
    mc_lasterr = 0.0
    mc_lastdir = 0.0
    if dist <= 0:
        return
    # 速度填 0 / 负数时必须直接退出：
    #   mc_line_step 的输出是 mc_set4(speed+out, speed-out, ...)，
    #   speed=0 时只剩 PD 的 out 在驱动四轮 -> 车不往前走、原地打转，
    #   而且编码不增长，要白等到超时才停。
    if speed <= 0:
        return
    mc_zero_code()
    guard = 3.0 + dist * 1.5
    t0 = time.time()
    while time.time() - t0 < guard:
        mc_line_step(speed)
        if mc_dist_cm() >= dist:
            break
    mc_stop()


def mc_junc_leave(speed):
    # 车正压在路口横线上时，先巡线开出去：
    #   往前走，直到连续 mc_junc_hold 拍都判不出任何路口为止。
    #   返回 True = 确实开出去过。
    #   解决的就是「连着两块『巡线遇路口停』选同一种路口，同一个路口被停两次」：
    #     第一块停在右路口 -> 车还压在横线上 -> 第二块一进循环判定立刻成立 ->
    #     攒够拍数又「停」一次，车几乎没动。
    global mc_lasterr, mc_lastdir
    mc_lasterr = 0.0
    mc_lastdir = 0.0
    ok = 0
    t0 = time.time()
    lastd = mc_dist_cm()
    tmove = t0
    while True:
        mc_line_step(speed)
        v = mc_last_v
        lv = mc_level_cached(v)
        if mc_any_junc(v, lv):
            ok = 0
        else:
            ok = ok + 1
            if ok >= mc_junc_hold:
                return True
        # 保险丝 1：开出去最多花 mc_junc_max 秒（线太宽 / 一直报压线）
        if time.time() - t0 > mc_junc_max:
            return False
        # 保险丝 2：卡住（编码值不增长）
        d = mc_dist_cm()
        if d > lastd + 0.1:
            lastd = d
            tmove = time.time()
        elif time.time() - tmove > mc_junc_stall:
            return False


def mc_line_junction(jtype, speed, out):
    # 巡线，遇到指定路口停。
    #   jtype 1 左路口 / 2 右路口 / 3 T路口（和 PID巡线 同号）
    #   out   停稳后笔直冲出多少 cm（0 = 就停在路口横线上）
    #   判定用「连续 mc_junc_hold 拍都命中」去抖：虚线段偏到一侧造成的误判
    #   只持续一两拍，挡得住；真路口是连续横线，会一直命中（最多晚两拍停）。
    global mc_lasterr, mc_lastdir, mc_junc_last
    mc_lasterr = 0.0
    mc_lastdir = 0.0
    if speed <= 0:
        # 速度 0 / 负数：mc_line_step 输出 speed±out 只剩 PD 在驱动四轮，
        #   车不往前走、原地打转，编码不增长，要白等到超时
        return
    jt = int(jtype)
    if jt < 1 or jt > 3:
        jt = 1
    # 上一块就是停在同一种路口上 -> 车正压着横线，先开出去
    if mc_junc_last == jt:
        mc_junc_leave(speed)
    hold = 0
    found = 0
    t0 = time.time()
    lastd = mc_dist_cm()
    tmove = t0
    while True:
        mc_line_step(speed)
        v = mc_last_v
        lv = mc_level_cached(v)
        if mc_junc(v, lv, jt):
            hold = hold + 1
            if hold >= mc_junc_hold:
                found = 1
                break
        elif hold > 0:
            # 漏一拍只减 1，不清零：车压在横线上时读数本来就会抖，
            #   命中-漏一拍-命中 这种节奏如果清零，计数永远攒不够，
            #   车会压着横线继续往前开
            hold = hold - 1
        # 保险丝 1：总时长（一直找不到目标路口）
        if time.time() - t0 > mc_junc_max:
            break
        # 保险丝 2：卡住（编码值不增长）
        d = mc_dist_cm()
        if d > lastd + 0.1:
            lastd = d
            tmove = time.time()
        elif time.time() - tmove > mc_junc_stall:
            break
    mc_stop()
    if out > 0:
        # 冲出：笔直走 out 厘米，走完车已经离开横线，下一块正常找
        mc_move(0, speed, out)
        mc_junc_last = 0
    elif found:
        # 确实停在路口上，记下类型：下一块如果又选同一种路口，要先开出去
        mc_junc_last = jt
    else:
        # 超时 / 卡住退出的：车不一定在路口上，别记 ——
        #   记了会让下一块同类型的积木白跑一段「开出去」
        mc_junc_last = 0
`;
                    return `mc_setup(${d}, ${b}, ${c})\r\n`;
                },
                block_mcTurnFix3QzXp: function (block) {
                    const Py = ScratchBlocks.Python;
                    const k = Py.valueToCode(block, "k", 16) || "100";
                    return `mc_set_turn(${k})\r\n`;
                },
                block_mcDir3QzXpKmWn: function (block) {
                    ScratchBlocks.Python.Import("rcu");
                    const a = block.getFieldValue("fl") || "1";
                    const b = block.getFieldValue("fr") || "1";
                    const c = block.getFieldValue("bl") || "1";
                    const d = block.getFieldValue("br") || "1";
                    return `mc_dir_fix(${a}, ${b}, ${c}, ${d})\r\n`;
                },
                block_mcFwd3QzXpKmWn: function (block) {
                    ScratchBlocks.Python.Import("rcu");
                    ScratchBlocks.Python.Import("time");
                    ScratchBlocks.Python.Import("math");
                    const Py = ScratchBlocks.Python;
                    const sp = Py.valueToCode(block, "sp", 16) || "50";
                    const dist = Py.valueToCode(block, "dist", 16) || "50";
                    return `mc_move(0, ${sp}, ${dist})\r\n`;
                },
                block_mcSide3QzXpKmWn: function (block) {
                    ScratchBlocks.Python.Import("rcu");
                    ScratchBlocks.Python.Import("time");
                    ScratchBlocks.Python.Import("math");
                    const Py = ScratchBlocks.Python;
                    const sp = Py.valueToCode(block, "sp", 16) || "50";
                    const dist = Py.valueToCode(block, "dist", 16) || "30";
                    return `mc_move(90, ${sp}, ${dist})\r\n`;
                },
                block_mcDiag3QzXpKmWn: function (block) {
                    ScratchBlocks.Python.Import("rcu");
                    ScratchBlocks.Python.Import("time");
                    ScratchBlocks.Python.Import("math");
                    const Py = ScratchBlocks.Python;
                    const dir = block.getFieldValue("dir") || "45";
                    const sp = Py.valueToCode(block, "sp", 16) || "50";
                    const dist = Py.valueToCode(block, "dist", 16) || "30";
                    return `mc_move(${dir}, ${sp}, ${dist})\r\n`;
                },
                block_mcTurn3QzXpKmWn: function (block) {
                    ScratchBlocks.Python.Import("rcu");
                    ScratchBlocks.Python.Import("time");
                    const Py = ScratchBlocks.Python;
                    const deg = Py.valueToCode(block, "deg", 16) || "90";
                    const sp = Py.valueToCode(block, "sp", 16) || "50";
                    return `mc_turn(${deg}, ${sp})\r\n`;
                },
                block_mcStop3QzXpKmWn: function (block) {
                    ScratchBlocks.Python.Import("rcu");
                    return `mc_stop()\r\n`;
                },
                block_mcLineKp3QzXpKm: function (block) {
                    const Py = ScratchBlocks.Python;
                    const kp = Py.valueToCode(block, "kp", 16) || "8";
                    const kd = Py.valueToCode(block, "kd", 16) || "3";
                    return `mc_set_line(${kp}, ${kd})\r\n`;
                },
                block_mcLineDist3QzXp: function (block) {
                    ScratchBlocks.Python.Import("rcu");
                    ScratchBlocks.Python.Import("time");
                    ScratchBlocks.Python.Import("trace");
                    const Py = ScratchBlocks.Python;
                    const sp = Py.valueToCode(block, "sp", 16) || "40";
                    const dist = Py.valueToCode(block, "dist", 16) || "50";
                    return `mc_line_dist(${sp}, ${dist})\r\n`;
                },
                block_mcLineJunc3QzXp: function (block) {
                    ScratchBlocks.Python.Import("rcu");
                    ScratchBlocks.Python.Import("time");
                    ScratchBlocks.Python.Import("trace");
                    const Py = ScratchBlocks.Python;
                    const jt = block.getFieldValue("jt") || "1";
                    const sp = Py.valueToCode(block, "sp", 16) || "40";
                    const out = Py.valueToCode(block, "out", 16) || "0";
                    return `mc_line_junction(${jt}, ${sp}, ${out})\r\n`;
                },
            },
        };
    }
    getInfo() {
        return {
            id: "MecanumWheelExt26Z",
            name: "麦轮底盘",
            color1: "#0F6E56",
            color2: "#085041",
            color3: "#04342C",
            blockIconURI:
                (this.imgs && this.imgs.blockIcon && this.imgs.blockIcon["MC"]) ||
                "",
            menuIconURI:
                (this.imgs && this.imgs.menuIcon && this.imgs.menuIcon["MC"]) ||
                "",
            supportDevice: ["E6", "E7", "M6"],
            blocks: [
                {
                    opcode: "block_mcInit3QzXpKmWn",
                    blockType: "command",
                    text: "初始化 轮直径 [d] cm 轮距 [b] cm 线色 [c]",
                    arguments: {
                        d: { type: "number", defaultValue: "6" },
                        b: { type: "number", defaultValue: "12" },
                        c: { type: "string", menu: "menu_mcColor", defaultValue: "1" },
                    },
                },
                {
                    opcode: "block_mcTurnFix3QzXp",
                    blockType: "command",
                    text: "设置转向修正 [k] %",
                    arguments: {
                        k: { type: "number", defaultValue: "100" },
                    },
                },
                {
                    opcode: "block_mcDir3QzXpKmWn",
                    blockType: "command",
                    text: "四轮方向 左前 [fl] 右前 [fr] 左后 [bl] 右后 [br]",
                    arguments: {
                        fl: { type: "string", menu: "menu_mcSign", defaultValue: "1" },
                        fr: { type: "string", menu: "menu_mcSign", defaultValue: "1" },
                        bl: { type: "string", menu: "menu_mcSign", defaultValue: "1" },
                        br: { type: "string", menu: "menu_mcSign", defaultValue: "1" },
                    },
                },
                {
                    opcode: "block_mcFwd3QzXpKmWn",
                    blockType: "command",
                    text: "走距离 速度 [sp] 距离 [dist] cm",
                    arguments: {
                        sp: { type: "number", defaultValue: "50" },
                        dist: { type: "number", defaultValue: "50" },
                    },
                },
                {
                    opcode: "block_mcSide3QzXpKmWn",
                    blockType: "command",
                    text: "横移 速度 [sp] 距离 [dist] cm",
                    arguments: {
                        sp: { type: "number", defaultValue: "50" },
                        dist: { type: "number", defaultValue: "30" },
                    },
                },
                {
                    opcode: "block_mcDiag3QzXpKmWn",
                    blockType: "command",
                    text: "斜走 [dir] 速度 [sp] 距离 [dist] cm",
                    arguments: {
                        dir: { type: "string", menu: "menu_mcDiag", defaultValue: "45" },
                        sp: { type: "number", defaultValue: "50" },
                        dist: { type: "number", defaultValue: "30" },
                    },
                },
                {
                    opcode: "block_mcTurn3QzXpKmWn",
                    blockType: "command",
                    text: "转角度 [deg] 度 速度 [sp]",
                    arguments: {
                        deg: { type: "number", defaultValue: "90" },
                        sp: { type: "number", defaultValue: "50" },
                    },
                },
                {
                    opcode: "block_mcStop3QzXpKmWn",
                    blockType: "command",
                    text: "停车",
                },
                {
                    opcode: "block_mcLineKp3QzXpKm",
                    blockType: "command",
                    text: "设置巡线 Kp [kp] Kd [kd]",
                    arguments: {
                        kp: { type: "number", defaultValue: "8" },
                        kd: { type: "number", defaultValue: "3" },
                    },
                },
                {
                    opcode: "block_mcLineDist3QzXp",
                    blockType: "command",
                    text: "巡线距离 速度 [sp] 距离 [dist] cm",
                    arguments: {
                        sp: { type: "number", defaultValue: "40" },
                        dist: { type: "number", defaultValue: "50" },
                    },
                },
                {
                    opcode: "block_mcLineJunc3QzXp",
                    blockType: "command",
                    text: "巡线遇路口停 速度 [sp] 路口类型 [jt] 冲出 [out] cm",
                    arguments: {
                        sp: { type: "number", defaultValue: "40" },
                        jt: {
                            type: "string",
                            menu: "menu_mcJunc",
                            defaultValue: "1",
                        },
                        out: { type: "number", defaultValue: "0" },
                    },
                },
            ],
            menus: {
                menu_mcColor: "menu_mcColor",
                menu_mcSign: "menu_mcSign",
                menu_mcDiag: "menu_mcDiag",
                menu_mcJunc: "menu_mcJunc",
            },
        };
    }

    menu_mcColor() {
        // ★ 全平台统一：0 = 白线，1 = 黑线（和 PID巡线 / 数据测试 一致）
        //   显示顺序仍是「黑线 / 白线」，只把值改成一样的，方便对照生成的代码。
        return [
            { text: "黑线", value: "1" },
            { text: "白线", value: "0" },
        ];
    }

    menu_mcSign() {
        return [
            { text: "正转", value: "1" },
            { text: "反转", value: "-1" },
        ];
    }

    menu_mcDiag() {
        return [
            { text: "右前", value: "45" },
            { text: "右后", value: "135" },
            { text: "左后", value: "225" },
            { text: "左前", value: "315" },
        ];
    }

    menu_mcJunc() {
        // 和 PID巡线 的「路口类型」同号同含义：
        //   1 左路口 / 2 右路口 / 3 T路口
        return [
            { text: "左路口", value: "1" },
            { text: "右路口", value: "2" },
            { text: "T路口", value: "3" },
        ];
    }

    block_mcInit3QzXpKmWn(args) {}
    block_mcTurnFix3QzXp(args) {}
    block_mcDir3QzXpKmWn(args) {}
    block_mcFwd3QzXpKmWn(args) {}
    block_mcSide3QzXpKmWn(args) {}
    block_mcDiag3QzXpKmWn(args) {}
    block_mcTurn3QzXpKmWn(args) {}
    block_mcStop3QzXpKmWn(args) {}
    block_mcLineKp3QzXpKm(args) {}
    block_mcLineDist3QzXp(args) {}
    block_mcLineJunc3QzXp(args) {}
}
(function () {
    return {
        MecanumWheelExt26Z: MecanumWheelExt26ZBlock,
    };
})();
