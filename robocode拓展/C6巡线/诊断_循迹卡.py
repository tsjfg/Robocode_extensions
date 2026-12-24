# ============================================================
#  C6 循迹卡（BE-1157）诊断程序
#
#  用途：验证三件事，为后续调参 / 排查提供依据
#    1) 7 路数字状态 / 模拟值读得到吗？模拟值是 12 位还是 8 位？
#    2) 固件自带的 11 种路口状态是否有效？ -> 对照官方「循迹卡」模块的菜单
#    3) （可选）左马达 M1 反向有没有设对？ -> 确认轮子都往前转
#
#  接口对照（和官方内置「循迹卡」模块 TarckCard 一致）：
#    trace.GetTraceV2I2C(port, 20 + 通道号)     模拟值，通道 1~7 -> 寄存器 21~27
#    trace.GetTraceV2I2CState(port, 通道号)     单路数字状态（黑线 = 1，白线 = 0）
#    trace.GetTraceV2I2CChxState(port, 模式)    官方 11 种路口状态（见下面 J 行说明）
#    trace.SetTraceV2I2Threshold(port, 秒)      卡自动标定阈值 N 秒（可选，本程序不用）
#
#  硬件接线（固定）：
#      控制器 : C6-RCU
#      循迹卡 : BE-1157，插 P1 口（7 路通道 1~7）
#      马达   : BE-3581，左马达 M1 / 右马达 M2
#
#  怎么跑：
#    1. RoboCode -> 新建作品 -> 切到「代码」模式（Python）
#    2. 把本文件内容整段粘贴进去 -> 下载到控制器
#    3. 控制器屏幕实时刷新，按右键退出
#
#  屏幕显示说明（5 行）：
#    第 1 行  ST 0001000   7 路「是否检测到线」的原始状态（1 = 检测到）
#    第 2 行  AN 3330333   7 路模拟值粗读数（12 位量程显示千位，8 位量程显示百位）
#    第 3 行  J T L        当前命中的路口状态（- 表示一个都没命中）
#                          1=T型路口(1-----1)  2=左路口(ㅓ 1------)  3=右路口(ㅏ ------1)
#                          4=中间路口(--111--) 5~11=通道1~7单独遇线
#    第 4 行  R1 ...       7 路模拟值完整数字（前 4 路）
#    第 5 行  R2 ...       7 路模拟值完整数字（后 3 路）
#
#  怎么测：
#    A. 车放直道上（只有中间一路压线）   -> 记下 ST / AN / R1 / R2
#    B. 车放左路口（左支线）             -> 记下 J 是几
#    C. 车放右路口                       -> 记下 J 是几
#    D. 车放 T 路口（横线穿过）           -> 记下 J 是几
#    E. 车放十字路口                     -> 记下 J 是几
#    F. 车完全离开线                     -> 记下 ST / J
#    G. 车在白线赛道上（线是白的）       -> 记下 ST（黑线压线 = 1，白线压线 = 0）
#
#  把这组数据发回来，就能确定：
#    - 模拟值能不能用来做连续重心法（R1/R2 有明显变化就说明能）
#    - 模拟值是 12 位（0~4095）还是 8 位（0~255） -> 对应底层
#      PID_TRACE_CONTRAST（300）还是 PID_TRACE_CONTRAST8（30）
#    - 官方 11 种路口状态（1~4）在你的场地上准不准；扩展里的路口判断
#      是底层自己按模拟值算的，不依赖这组硬件状态
# ============================================================

import rcu
import trace
import time
import motor

PORT = 1          # 循迹卡插在哪个端口（固定 P1，按实际改）
MOTOR_TEST = 0    # 改成 1：开机先做 1 秒「左马达反向」方向自检（车会动，抬起来跑）


def show(y, s):
    try:
        rcu.SetDisplayString(y, s, 0xFFFF, 0x0000)
    except:
        try:
            rcu.SetDisplayString(y, s)
        except:
            rcu.SetDisplayStr(y, s)


def clear():
    try:
        rcu.SetLCDClear(0x0000)
    except:
        pass


def motor_dir_test():
    # 验证「左马达 M1 反向」：M1 反向 + M2 正向，两边都给正速度，应该都往前转
    motor.SetMotorStop(1)
    motor.SetMotorStop(2)
    motor.SetMotorDirection(1, 1)   # M1 反向（C6 必须在程序里设，没有拨码）
    motor.SetMotorDirection(2, 0)   # M2 正向
    rcu.SetWaitForTime(0.2)
    motor.SetMotor(1, 35)
    motor.SetMotor(2, 35)
    rcu.SetWaitForTime(1.0)
    motor.SetMotorStop(1)
    motor.SetMotorStop(2)


def read_state():
    s = ""
    for i in range(1, 8):
        v = trace.GetTraceV2I2CState(PORT, i)
        s = s + ("1" if v == 1 else "0")
    return s


def read_analog():
    out = []
    for i in range(1, 8):
        out.append(trace.GetTraceV2I2C(PORT, 20 + i))   # 寄存器 20 + 通道号 -> 21~27
    return out


# 官方「循迹卡」模块 GetTraceV2I2CChxState 的 11 种状态（与菜单文字一致）
J_NAMES = ["T", "L", "R", "M", "#1", "#2", "#3", "#4", "#5", "#6", "#7"]


def read_junction():
    hit = ""
    for k in range(1, 12):
        if trace.GetTraceV2I2CChxState(PORT, k) == 1:
            hit = hit + J_NAMES[k - 1] + " "
    return hit if hit else "-"


clear()
show(1, "C6 TRACE")
show(2, "INIT...")
rcu.SetWaitForTime(0.5)

if MOTOR_TEST == 1:
    show(3, "MOTOR TEST")
    motor_dir_test()
    show(3, "DIR OK?")
    rcu.SetWaitForTime(1.2)

while True:
    try:
        st = read_state()
    except:
        st = "STATE-ERR"

    try:
        an = read_analog()
        mx = 0
        for v in an:
            if v > mx:
                mx = v
        # 12 位量程（最大 > 255）按千位显示，8 位量程按百位显示
        unit = 1000 if mx > 255 else 100
        an_s = ""
        for v in an:
            an_s = an_s + str(v // unit)
        raw1 = ""
        raw2 = ""
        for i in range(4):
            raw1 = raw1 + str(an[i]) + " "
        for i in range(4, 7):
            raw2 = raw2 + str(an[i]) + " "
    except:
        an_s = "ANALOG-ERR"
        raw1 = ""
        raw2 = ""

    try:
        jc = read_junction()
    except:
        jc = "J-ERR"

    show(1, "ST " + st)
    show(2, "AN " + an_s)
    show(3, "J  " + jc)
    show(4, "R1 " + raw1)
    show(5, "R2 " + raw2)

    # 按右键退出（读不到按键就继续跑，不影响诊断）
    try:
        if rcu.GetRightButton() == 1:
            break
    except:
        pass

    rcu.SetWaitForTime(0.15)

motor.SetMotorStop(1)
motor.SetMotorStop(2)
clear()
show(1, "BYE")
