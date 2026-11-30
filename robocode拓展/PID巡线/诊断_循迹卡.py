# ============================================================
#  循迹卡（7 光电）诊断程序
#
#  用途：验证两件事，为后续优化提供依据
#    1) 模拟值读得到吗？范围多大？        -> 决定「模拟值重心法」能不能开
#    2) 固件的 11 种路口类型分别对应什么？  -> 决定「硬件路口判断」能不能用
#
#  怎么跑：
#    1. RoboCode -> 新建作品 -> 切到「代码」模式（Python）
#    2. 把本文件内容整段粘贴进去 -> 下载到控制器
#    3. 控制器屏幕会实时刷新，按右键退出
#
#  屏幕显示说明：
#    第 1 行  ST 0001000   7 路「是否检测到黑线」的原始状态（1 = 检测到）
#    第 2 行  AN 3330333   7 路模拟值，只显示千位（3 = 3000~3999，0 = 0~999）
#    第 3 行  J 1 2        当前命中的路口类型编号（- 表示一个都没命中）
#    第 4 行  RAW          7 路模拟值的完整数字（分两行，供抄录）
#    第 5 行
#
#  怎么测：
#    A. 车放直道上（只有中间一路压线）   -> 记下 ST / AN / J
#    B. 车放左路口（左支线）             -> 记下 J 是几
#    C. 车放右路口                       -> 记下 J 是几
#    D. 车放 T 路口（横线穿过）           -> 记下 J 是几
#    E. 车放十字路口                     -> 记下 J 是几
#    F. 车完全离开线                     -> 记下 ST 和 J
#
#  把这 6 组数据发回来，就能确定：
#    - 模拟值能不能用来做连续重心法（AN 有明显变化就说明能）
#    - 11 种路口类型里哪几个是「左 / 右 / T / 十字」
# ============================================================

import rcu
import time
import trace

PORT = 1          # 循迹卡插在哪个端口，按实际改

def show(y, s):
    try:
        rcu.SetDisplayString(y, s, 0xFFFF, 0x0000)
    except:
        rcu.SetDisplayStr(y, s)

def clear():
    try:
        rcu.SetLCDClear(0x0000)
    except:
        pass

def read_state():
    s = ""
    for i in range(1, 8):
        v = trace.GetTraceV2I2CState(PORT, i)
        s = s + ("1" if v == 1 else "0")
    return s

def read_analog():
    out = []
    for i in range(1, 8):
        out.append(trace.GetTraceV2I2C(PORT, i))
    return out

def read_junction():
    hit = ""
    for k in range(1, 12):
        if trace.GetTraceV2I2CChxState(PORT, k) == 1:
            hit = hit + str(k) + " "
    return hit if hit else "-"

clear()
show(1, "INIT...")
rcu.SetWaitForTime(0.5)

while True:
    try:
        st = read_state()
    except:
        st = "STATE-ERR"

    try:
        an = read_analog()
        an_s = ""
        for v in an:
            an_s = an_s + str(v // 1000)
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

clear()
show(1, "BYE")
