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
                    Py.definition_variables["mc_inv"] = "mc_inv = 0";
                    Py.definition_variables["mc_port"] = "mc_port = 1";
                    Py.definition_variables["mc_lasterr"] = "mc_lasterr = 0.0";
                    Py.definition_variables["mc_lastdir"] = "mc_lastdir = 0.0";
                    Py.definition_variables["mc_kp"] = "mc_kp = 8.0";
                    Py.definition_variables["mc_kd"] = "mc_kd = 3.0";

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
    # inv = 线色，0 黑线 / 1 白线（只在整排读不出线时兜底用）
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
    rcu.SetMotor(i + 1, v)


def mc_set4(a, b, c, d):
    mc_apply(0, a)
    mc_apply(1, b)
    mc_apply(2, c)
    mc_apply(3, d)


def mc_stop():
    mc_set4(0, 0, 0, 0)


def mc_zero_code():
    rcu.SetMotorCode(1)
    rcu.SetMotorCode(2)
    rcu.SetMotorCode(3)
    rcu.SetMotorCode(4)


def mc_dist_cm():
    # 四轮编码绝对值的平均，换算成 cm（倒着走也是正数）
    if mc_ppc <= 0:
        return 0.0
    c1 = rcu.GetMotorCode(1)
    c2 = rcu.GetMotorCode(2)
    c3 = rcu.GetMotorCode(3)
    c4 = rcu.GetMotorCode(4)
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


def mc_sensor(n):
    # 灰度探头第 n 路：1 = 压线
    n = int(n)
    if n < 1:
        n = 1
    if n > 7:
        n = 7
    v = mc_trace()
    lv = mc_lvl(v)
    if lv < 0:
        # 判不出就按「线色」兜底
        if mc_inv > 0:
            lv = 0
        else:
            lv = 1
    if ((v >> (n - 1)) & 1) == lv:
        return 1
    return 0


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
    #   整排读不出线时，按上次的方向给个满偏，车还能拐回来
    global mc_lastdir
    lv = mc_lvl(v)
    if lv < 0:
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
    global mc_lasterr
    rcu.SetWaitForTime(0.01)
    e = mc_line_err(mc_trace())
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


def mc_line_to(sensor, speed):
    # 巡线到指定探头压线停（20 秒超时保命）
    global mc_lasterr, mc_lastdir
    mc_lasterr = 0.0
    mc_lastdir = 0.0
    if speed <= 0:
        return          # 同上：速度 0 会让车原地打转，别白等 20 秒
    t0 = time.time()
    while True:
        if mc_sensor(sensor) > 0:
            break
        if time.time() - t0 > 20.0:
            break
        mc_line_step(speed)
    mc_stop()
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
                block_mcLineTo3QzXpKm: function (block) {
                    ScratchBlocks.Python.Import("rcu");
                    ScratchBlocks.Python.Import("time");
                    ScratchBlocks.Python.Import("trace");
                    const Py = ScratchBlocks.Python;
                    const s = block.getFieldValue("s") || "4";
                    const sp = Py.valueToCode(block, "sp", 16) || "40";
                    return `mc_line_to(${s}, ${sp})\r\n`;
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
                        c: { type: "string", menu: "menu_mcColor", defaultValue: "0" },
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
                    opcode: "block_mcLineTo3QzXpKm",
                    blockType: "command",
                    text: "巡线到探头 [s] 速度 [sp]",
                    arguments: {
                        s: { type: "string", menu: "menu_mcSensor", defaultValue: "4" },
                        sp: { type: "number", defaultValue: "40" },
                    },
                },
            ],
            menus: {
                menu_mcColor: "menu_mcColor",
                menu_mcSign: "menu_mcSign",
                menu_mcDiag: "menu_mcDiag",
                menu_mcSensor: "menu_mcSensor",
            },
        };
    }

    menu_mcColor() {
        return [
            { text: "黑线", value: "0" },
            { text: "白线", value: "1" },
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

    menu_mcSensor() {
        return [
            { text: "S1", value: "1" },
            { text: "S2", value: "2" },
            { text: "S3", value: "3" },
            { text: "S4", value: "4" },
            { text: "S5", value: "5" },
            { text: "S6", value: "6" },
            { text: "S7", value: "7" },
            { text: "S8", value: "8" },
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
    block_mcLineTo3QzXpKm(args) {}
}
(function () {
    return {
        MecanumWheelExt26Z: MecanumWheelExt26ZBlock,
    };
})();
