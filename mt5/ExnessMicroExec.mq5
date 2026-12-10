//+------------------------------------------------------------------+
//|                                              ExnessMicroExec.mq5 |
//|     Sub-Minute Microstructure Execution Engine (Exness MT5)      |
//|  Pure tick-by-tick execution timing (zero lagging indicators):   |
//|   - OPEN:  Tight spread gate + tick-flow imbalance + impulse     |
//|   - CLOSE: Exhaustion reversal, profit stall timer, 75% peak     |
//|            profit lock, adverse-tick instant abort, <60s cap     |
//+------------------------------------------------------------------+
#property copyright "ZeroCost MicroExec"
#property version   "3.00"
#property strict

#include <Trade\Trade.mqh>

//--- Sizing & Compounding
input double LotSize             = 0.10;   // Base lot size (fixed while validating v3)
input bool   AutoCompoundLots    = false;  // Keep fixed lots during live validation (enable after 80%+ WR confirmed)
input double BaseEquityForLots   = 1000.0; // Base equity for lot scaling
input double MaxLots             = 0.30;   // Max lot cap

//--- Perfect Entry Microstructure Gates (Calibrated from 204 Real Live Trades)
input bool   FadeSpikes          = true;   // TRUE = Fade sudden spikes (buy flush, sell spike); FALSE = Chase impulse
input bool   ConfirmTurnTick     = true;   // Wait for 1st counter-tick before fading (avoids catching falling knives)
input int    ImbalanceWindow     = 7;      // Last N price ticks to measure order-flow spike
input int    MinDominantTicks    = 5;      // Min ticks in same direction out of ImbalanceWindow (e.g. 5/7)
input int    MinImpulsePoints    = 550;    // 550+ pts only (204-trade audit: <550 pts lost -$496, 550+ = 71% raw WR)
input int    MaxWindowSeconds    = 8;      // Spike must happen within <= 8 seconds
input int    MaxSpreadPoints     = 220;    // Hard spread ceiling (220 Gold, 900 BTC)
input double SpreadRatioMax      = 1.15;   // Only enter when spread <= avgSpread * 1.15

//--- Perfect Exit Microstructure Triggers (Spread-Multiple Calibrated)
input double GreenFloorArmSp     = 0.50;   // Arm green-floor at +0.50x spread (78.9% of all trades reach this!)
input double GreenFloorKeepRatio = 0.40;   // Never let a +0.50x green trade turn red (close at 40% of peak or +$0.15)
input double MinGreenLockUsd     = 2.20;   // Once profit >= +$2.20 (per base lot), arm 2-tick exhaustion exit
input int    RevTicksToClose     = 2;      // Close green trade if 2 consecutive ticks reverse against us
input int    ProfitStallSeconds  = 4;      // Close green trade if no new profit peak for 4 seconds
input double PeakKeepRatio       = 0.72;   // Lock at least 72% of peak profit once >= TrailStartUsd
input double TrailStartUsd       = 3.50;   // Arm 72% peak profit lock at +$3.50 (per base lot)
input double HardTakeProfitUsd   = 10.00;  // Instant close at +$10.00 (per base lot)
input double QuickAbortLossUsd   = 5.50;   // Stop-loss at -$5.50 (floored >= 2.6x live spread, down from 4.5x!)
input int    MinHoldBeforeSlSec  = 4;      // Ignore first 4s opening spread jitter
input int    MaxHoldSeconds      = 30;     // 30s hard cap (204-trade audit: 40s+ trades only won 36.8%)
input int    CooldownSeconds     = 5;      // 5s pause after a win
input int    LossCooldownSeconds = 20;     // 20s pause after an SL loss
input int    SameSideLossLockSec = 60;     // Block re-entering the same losing side for 60s (anti-knife-catch)

//--- Safety Guards
input double TargetEquity        = 2000.0; // Auto-stop when equity hits $2,000
input bool   AllowLiveAccount    = false;  // Safety lock: Demo / Tester ONLY
input ulong  MagicNumber         = 20267777;

CTrade trade;

struct MicroTick
{
   double bid;
   double ask;
   double mid;
   long   spread;
   ulong  ms;
};

MicroTick g_tape[];
int       g_tapeLen = 0;

ulong     g_posTicket = 0;
double    g_posPeakUsd = -1e9;
double    g_posMinUsd  = 1e9;
ulong     g_posPeakMs = 0;
int       g_adverseStreak = 0;
double    g_lastEvalMid = 0.0;
long      g_entrySpreadPts = 0;
double    g_entryImpulsePts = 0.0;
long      g_entryOpenSec = 0;
string    g_entrySide = "";
double    g_entryLots = 0.0;

void LogTradeToJournal(ulong ticket, string side, double lots, long heldSec, double pnl, string exitReason)
{
   string fname = "micro_journal.csv";
   bool exists = FileIsExist(fname, FILE_COMMON);
   int h = FileOpen(fname, FILE_READ | FILE_WRITE | FILE_CSV | FILE_ANSI | FILE_COMMON, ',');
   if(h == INVALID_HANDLE) return;
   if(!exists || FileSize(h) == 0)
      FileWrite(h, "timestamp", "symbol", "ticket", "side", "lots", "mode", "entrySpreadPts", "entryImpulsePts", "heldSec", "mfeUsd", "maeUsd", "pnlUsd", "exitReason");
   FileSeek(h, 0, SEEK_END);
   FileWrite(h,
      TimeToString(TimeCurrent(), TIME_DATE | TIME_SECONDS),
      _Symbol,
      (string)ticket,
      side,
      DoubleToString(lots, 2),
      FadeSpikes ? "FADE" : "IMPULSE",
      (string)g_entrySpreadPts,
      DoubleToString(g_entryImpulsePts, 1),
      (string)heldSec,
      DoubleToString(g_posPeakUsd, 2),
      DoubleToString(g_posMinUsd, 2),
      DoubleToString(pnl, 2),
      exitReason
   );
   FileClose(h);
}

ulong     g_lastActionMs = 0;
ulong     g_lastLossMs = 0;
string    g_lastLossSide = "";
int       g_opened = 0;
int       g_closed = 0;
int       g_wins = 0;
double    g_sessionPnl = 0.0;
bool      g_targetHit = false;
string    g_lastNote = "Listening to live tick tape...";

double CalcLots()
{
   double lots = LotSize;
   if(AutoCompoundLots && BaseEquityForLots > 0)
   {
      double eq = AccountInfoDouble(ACCOUNT_EQUITY);
      if(eq > 0) lots = LotSize * (eq / BaseEquityForLots);
   }
   double minL = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN);
   double maxL = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MAX);
   double step = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_STEP);
   if(minL <= 0) minL = 0.01;
   if(step <= 0) step = 0.01;
   if(lots < minL) lots = minL;
   if(lots > MaxLots) lots = MaxLots;
   if(maxL > 0 && lots > maxL) lots = maxL;
   lots = MathFloor(lots / step) * step;
   if(lots < minL) lots = minL;
   return NormalizeDouble(lots, 2);
}

void PushTape(double bid, double ask, long spreadPts, ulong nowMs)
{
   double mid = (bid + ask) * 0.5;
   if(g_tapeLen > 0 && MathAbs(g_tape[g_tapeLen - 1].mid - mid) < 1e-9)
      return;

   if(g_tapeLen < 50)
   {
      ArrayResize(g_tape, g_tapeLen + 1);
      g_tape[g_tapeLen].bid = bid;
      g_tape[g_tapeLen].ask = ask;
      g_tape[g_tapeLen].mid = mid;
      g_tape[g_tapeLen].spread = spreadPts;
      g_tape[g_tapeLen].ms = nowMs;
      g_tapeLen++;
   }
   else
   {
      for(int i = 1; i < 50; i++) g_tape[i - 1] = g_tape[i];
      g_tape[49].bid = bid;
      g_tape[49].ask = ask;
      g_tape[49].mid = mid;
      g_tape[49].spread = spreadPts;
      g_tape[49].ms = nowMs;
   }
}

double AvgSpread()
{
   int n = MathMin(g_tapeLen, 30);
   if(n <= 0) return (double)SymbolInfoInteger(_Symbol, SYMBOL_SPREAD);
   double s = 0.0;
   for(int i = g_tapeLen - n; i < g_tapeLen; i++) s += (double)g_tape[i].spread;
   return s / n;
}

bool GetMyOpenPosition(ulong &ticketOut, long &typeOut, double &volOut, double &profOut, long &openSecOut)
{
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong t = PositionGetTicket(i);
      if(t > 0 && PositionGetString(POSITION_SYMBOL) == _Symbol && PositionGetInteger(POSITION_MAGIC) == MagicNumber)
      {
         ticketOut  = t;
         typeOut    = PositionGetInteger(POSITION_TYPE);
         volOut     = PositionGetDouble(POSITION_VOLUME);
         profOut    = PositionGetDouble(POSITION_PROFIT);
         openSecOut = PositionGetInteger(POSITION_TIME);
         return true;
      }
   }
   return false;
}

void CloseTicket(ulong ticket, double prof, string reason, ulong nowMs)
{
   long heldSec = (g_entryOpenSec > 0) ? ((long)TimeCurrent() - g_entryOpenSec) : 0;
   if(trade.PositionClose(ticket))
   {
      LogTradeToJournal(ticket, g_entrySide, g_entryLots, heldSec, prof, reason);
      g_closed++;
      g_sessionPnl += prof;
      if(prof > 0) g_wins++;
      else
      {
         g_lastLossMs = nowMs;
         g_lastLossSide = g_entrySide;
      }
      g_posTicket = 0;
      g_posPeakUsd = -1e9;
      g_posMinUsd = 1e9;
      g_posPeakMs = 0;
      g_adverseStreak = 0;
      g_lastActionMs = nowMs;
      g_lastNote = reason;
   }
}

void UpdateHud(double bid, double ask, long spreadPts, double avgSp, int upT, int dnT, double impPts, bool hasPos, double curProf)
{
   if(MQLInfoInteger(MQL_TESTER) && !MQLInfoInteger(MQL_VISUAL_MODE)) return;
   bool isDemo = (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO);
   double wr = (g_closed > 0) ? ((double)g_wins / g_closed * 100.0) : 0.0;
   Comment(StringFormat(
      "=== Exness MicroExec v3.0 (204-Trade Tuned) ===\n"
      "Mode:     %s | Target: $%.0f %s\n"
      "Symbol:   %s | Bid: %.3f | Ask: %.3f | Spread: %d (avg %.0f)\n"
      "Flow(%d):  UP=%d / DN=%d | Impulse: %+.0f pts (Trig +/-%d)\n"
      "Balance:  $%.2f | Equity: $%.2f | Open: %s ($%+.2f)\n"
      "Execs:    %d opened / %d closed | WinRate: %.1f%% | PnL: %+.2f\n"
      "Last:     %s",
      isDemo ? "EXNESS DEMO" : (AllowLiveAccount ? "EXNESS LIVE" : "LIVE LOCKED"),
      TargetEquity, g_targetHit ? "[TARGET HIT!]" : "",
      _Symbol, bid, ask, (int)spreadPts, avgSp,
      ImbalanceWindow, upT, dnT, impPts, MinImpulsePoints,
      AccountInfoDouble(ACCOUNT_BALANCE), AccountInfoDouble(ACCOUNT_EQUITY),
      hasPos ? "IN TRADE" : "FLAT", curProf,
      g_opened, g_closed, wr, g_sessionPnl, g_lastNote
   ));
}

int OnInit()
{
   trade.SetExpertMagicNumber(MagicNumber);
   trade.SetDeviationInPoints(60);
   EventSetMillisecondTimer(200);
   return(INIT_SUCCEEDED);
}

void OnDeinit(const int reason)
{
   EventKillTimer();
   Comment("");
}

void RunEngine()
{
   bool isDemo = (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO);
   bool isTester = (bool)MQLInfoInteger(MQL_TESTER);
   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double mid = (bid + ask) * 0.5;
   double pt  = SymbolInfoDouble(_Symbol, SYMBOL_POINT);
   if(pt <= 0) pt = 0.001;
   long spreadPts = SymbolInfoInteger(_Symbol, SYMBOL_SPREAD);
   ulong nowMs = GetTickCount64();

   PushTape(bid, ask, spreadPts, nowMs);
   double avgSp = AvgSpread();

   // 1. Target equity lock
   ulong ticket = 0; long pType = 0; double pVol = 0; double pProf = 0; long pOpenSec = 0;
   bool hasPos = GetMyOpenPosition(ticket, pType, pVol, pProf, pOpenSec);

   double eq = AccountInfoDouble(ACCOUNT_EQUITY);
   if(TargetEquity > 0 && eq >= TargetEquity)
   {
      if(!g_targetHit)
      {
         g_targetHit = true;
         if(hasPos) CloseTicket(ticket, pProf, "TARGET $2,000 HIT!", nowMs);
         g_lastNote = StringFormat("TARGET $%.2f HIT!", eq);
      }
      UpdateHud(bid, ask, spreadPts, avgSp, 0, 0, 0, false, 0);
      return;
   }

   // 2. PERFECT EXIT MANAGEMENT (spread-aware SL/TP + exhaustion + stall + 72% peak lock)
   if(hasPos)
   {
      double scale = (LotSize > 0) ? (pVol / LotSize) : 1.0;
      double tickVal = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE);
      double tickSz  = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
      double spreadUsd = (tickSz > 0 && tickVal > 0) ? ((spreadPts * pt / tickSz) * tickVal * pVol) : 2.0;

      double greenArm = spreadUsd * GreenFloorArmSp;
      double minGreen = MathMax(MinGreenLockUsd * scale, spreadUsd * 1.10);
      double trStart  = MathMax(TrailStartUsd * scale, spreadUsd * 1.65);
      double hardTp   = MathMax(HardTakeProfitUsd * scale, spreadUsd * 4.0);
      double abortSl  = MathMax(QuickAbortLossUsd * scale, spreadUsd * 2.60);
      long heldSec    = (long)TimeCurrent() - pOpenSec;

      if(ticket != g_posTicket)
      {
         g_posTicket = ticket;
         g_posPeakUsd = pProf;
         g_posMinUsd = pProf;
         g_posPeakMs = nowMs;
         g_adverseStreak = 0;
         g_lastEvalMid = mid;
         g_entryOpenSec = pOpenSec;
         g_entrySide = (pType == POSITION_TYPE_BUY) ? "BUY" : "SELL";
         g_entryLots = pVol;
      }
      else
      {
         if(pProf > g_posPeakUsd)
         {
            g_posPeakUsd = pProf;
            g_posPeakMs = nowMs;
         }
         if(pProf < g_posMinUsd) g_posMinUsd = pProf;
         if(MathAbs(mid - g_lastEvalMid) > 1e-9)
         {
            bool adverse = (pType == POSITION_TYPE_BUY) ? (mid < g_lastEvalMid) : (mid > g_lastEvalMid);
            if(adverse) g_adverseStreak++;
            else g_adverseStreak = 0;
            g_lastEvalMid = mid;
         }
      }

      ulong stallMs = (nowMs > g_posPeakMs) ? (nowMs - g_posPeakMs) : 0;
      string exitWhy = "";

      if(hardTp > 0 && pProf >= hardTp)
         exitWhy = StringFormat("HARD TP +$%.2f (%ds)", pProf, (int)heldSec);
      else if(abortSl > 0 && heldSec >= MinHoldBeforeSlSec && pProf <= -abortSl)
         exitWhy = StringFormat("SL -$%.2f (%ds)", MathAbs(pProf), (int)heldSec);
      else if(g_posPeakUsd >= trStart && pProf <= g_posPeakUsd * PeakKeepRatio)
         exitWhy = StringFormat("PEAK LOCK +$%.2f (pk $%.2f, %ds)", pProf, g_posPeakUsd, (int)heldSec);
      else if(g_posPeakUsd >= greenArm && pProf <= MathMax(0.15, g_posPeakUsd * GreenFloorKeepRatio))
         exitWhy = StringFormat("GREEN FLOOR %+.2f (pk $%.2f, %ds)", pProf, g_posPeakUsd, (int)heldSec);
      else if(pProf >= minGreen && g_adverseStreak >= RevTicksToClose)
         exitWhy = StringFormat("EXHAUSTION REV +$%.2f (%ds)", pProf, (int)heldSec);
      else if(pProf >= minGreen && stallMs >= (ulong)ProfitStallSeconds * 1000)
         exitWhy = StringFormat("STALL EXIT +$%.2f (%ds)", pProf, (int)heldSec);
      else if(MaxHoldSeconds > 0 && heldSec >= MaxHoldSeconds)
         exitWhy = StringFormat("TIME CAP %ds (%+.2f)", (int)heldSec, pProf);

      if(exitWhy != "")
      {
         CloseTicket(ticket, pProf, exitWhy, nowMs);
         hasPos = false;
         pProf = 0;
      }
      UpdateHud(bid, ask, spreadPts, avgSp, 0, 0, 0, hasPos, pProf);
      return;
   }

   // 3. PERFECT ENTRY TIMING (order-flow imbalance + impulse velocity + turn confirmation + anti-knife-catch)
   int upT = 0, dnT = 0;
   double impPts = 0.0;
   int needTicks = (FadeSpikes && ConfirmTurnTick) ? (ImbalanceWindow + 2) : (ImbalanceWindow + 1);
   if(g_tapeLen >= needTicks)
   {
      int endIdx = (FadeSpikes && ConfirmTurnTick) ? (g_tapeLen - 2) : (g_tapeLen - 1);
      int start  = endIdx - ImbalanceWindow;
      ulong dtMs = g_tape[endIdx].ms - g_tape[start].ms;
      impPts = (g_tape[endIdx].mid - g_tape[start].mid) / pt;

      for(int i = start + 1; i <= endIdx; i++)
      {
         if(g_tape[i].mid > g_tape[i - 1].mid) upT++;
         else if(g_tape[i].mid < g_tape[i - 1].mid) dnT++;
      }

      double lastTickDelta = g_tape[g_tapeLen - 1].mid - g_tape[g_tapeLen - 2].mid;
      bool turnedDown = (!ConfirmTurnTick || !FadeSpikes) ? true : (lastTickDelta < 0.0);
      bool turnedUp   = (!ConfirmTurnTick || !FadeSpikes) ? true : (lastTickDelta > 0.0);

      bool spreadOk = (spreadPts <= MaxSpreadPoints) && (spreadPts <= avgSp * SpreadRatioMax);
      bool speedOk  = (dtMs <= (ulong)MaxWindowSeconds * 1000);
      bool coolOk   = ((nowMs - g_lastActionMs) >= (ulong)CooldownSeconds * 1000) &&
                      (g_lastLossMs == 0 || (nowMs - g_lastLossMs) >= (ulong)LossCooldownSeconds * 1000);
      bool allowed  = (isDemo || isTester || AllowLiveAccount);

      if(allowed && spreadOk && speedOk && coolOk)
      {
         double lots = CalcLots();
         bool upSpike = (upT >= MinDominantTicks && impPts >= MinImpulsePoints);
         bool dnSpike = (dnT >= MinDominantTicks && impPts <= -MinImpulsePoints);

         // FadeSpikes=true: SELL sudden spike up after 1st down-tick, BUY sudden flush down after 1st up-tick
         bool doBuy  = FadeSpikes ? (dnSpike && turnedUp)   : upSpike;
         bool doSell = FadeSpikes ? (upSpike && turnedDown) : dnSpike;

         // Anti-knife-catch: never re-enter the exact same losing side within SameSideLossLockSec
         bool sameSideLocked = (g_lastLossMs > 0 && (nowMs - g_lastLossMs) < (ulong)SameSideLossLockSec * 1000);
         if(sameSideLocked && g_lastLossSide == "BUY")  doBuy = false;
         if(sameSideLocked && g_lastLossSide == "SELL") doSell = false;

         if(doBuy)
         {
            if(trade.Buy(lots, _Symbol, 0.0, 0.0, 0.0, FadeSpikes ? "MicroFade BUY" : "MicroExec BUY"))
            {
               g_entrySpreadPts = spreadPts;
               g_entryImpulsePts = impPts;
               g_opened++;
               g_lastActionMs = nowMs;
               g_lastNote = StringFormat("BUY %.2f @ %.3f (%s %+.0fpts)", lots, ask, FadeSpikes ? "FADE" : "IMP", impPts);
            }
         }
         else if(doSell)
         {
            if(trade.Sell(lots, _Symbol, 0.0, 0.0, 0.0, FadeSpikes ? "MicroFade SELL" : "MicroExec SELL"))
            {
               g_entrySpreadPts = spreadPts;
               g_entryImpulsePts = impPts;
               g_opened++;
               g_lastActionMs = nowMs;
               g_lastNote = StringFormat("SELL %.2f @ %.3f (%s %+.0fpts)", lots, bid, FadeSpikes ? "FADE" : "IMP", impPts);
            }
         }
      }
   }

   UpdateHud(bid, ask, spreadPts, avgSp, upT, dnT, impPts, false, 0);
}

void OnTick()  { RunEngine(); }
void OnTimer() { RunEngine(); }
//+------------------------------------------------------------------+
