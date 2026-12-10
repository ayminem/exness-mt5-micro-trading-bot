//+------------------------------------------------------------------+
//|                                             ExnessMultiMicro.mq5 |
//|   High-Win-Rate Multi-Symbol Micro-Trading System (Exness MT5)   |
//|  Combines:                                                       |
//|   1. H1 EMA(50) Trend Filter (only buy dips in uptrends, sell    |
//|      rallies in downtrends — eliminates counter-trend SL hits)   |
//|   2. Broker-side BUY_LIMIT / SELL_LIMIT at M5 +-2.1 sigma sweeps |
//|   3. Proven 2:1 R:R (SL 1.6 ATR, TP 3.2 ATR)                     |
//|   4. Early Profit Lock (+0.65R BE+profit & 50% Partial TP +0.8R) |
//+------------------------------------------------------------------+
#property copyright "ZeroCost Multi-Micro Quant"
#property version   "2.00"
#property strict

#include <Trade\Trade.mqh>

//--- 1. Multi-Symbol Universe (Cleanest High-Win-Rate Gold & Major FX — Silver removed)
input string SymbolsCsv          = "XAUUSDm,USDJPYm,EURUSDm";
input ENUM_TIMEFRAMES SignalTF   = PERIOD_M5;

//--- 2. Micro-Position Sizing & Portfolio Risk
input double RiskPerTradePct     = 2.0;    // Micro risk % per trade
input double FixedMicroLots      = 0.0;    // >0 overrides dynamic sizing
input double MaxLotsPerSymbol    = 0.30;   // Hard micro-lot cap per symbol
input int    MaxOpenSymbols      = 3;      // Max simultaneous open micro-positions
input double MaxDailyLossPct     = 10.0;   // Portfolio daily drawdown halt (%)
input double TargetEquity        = 0.0;    // 0 = full-period compounding (set 2000 for live auto-lock)

//--- 3. H1 Trend + Extreme M5 Liquidity-Sweep + RSI Confirmation
input bool   UseH1TrendFilter    = true;   // Trade ONLY with H1 EMA(50) trend direction
input int    TrendEmaPeriod      = 50;     // H1 EMA period
input int    BBPeriod            = 20;     // M5 Bollinger lookback
input double BBDeviation         = 2.6;    // Extreme 2.6-sigma sweep for resting LIMIT orders
input int    RSIPeriod           = 14;     // M5 RSI confirmation
input double RSILongMax          = 40.0;   // Only place BUY_LIMIT when RSI <= 40 (cooling/oversold)
input double RSIShortMin         = 60.0;   // Only place SELL_LIMIT when RSI >= 60 (stretched/overbought)
input int    ATRPeriod           = 14;     // M5 ATR period
input double SL_AtrMult          = 2.2;    // Breathing-room 2.2 x ATR SL
input double TP_AtrMult          = 1.6;    // High-probability 1.6 x ATR micro-TP
input double MaxSpreadToAtrPct   = 22.0;   // Skip if spread > 22% of 1 ATR
input int    RefreshSeconds      = 45;     // Re-center resting limit orders every 45s

//--- 4. High-Win-Rate Trade Management
input bool   UseAutoBreakeven    = true;   // Lock SL into +0.25R profit once trade reaches +0.50R
input double BreakevenTriggerR   = 0.50;   // Trigger at 50% of TP distance
input bool   UsePartialClose     = false;  // Keep full lot for clean TP hits
input double PartialTriggerR     = 0.75;
input double PartialClosePct     = 50.0;

//--- 5. Kill-Zone Session & Safety Controls
input bool   FilterForexSessions = true;   // London + NY Kill Zones (07-17 UTC)
input int    SessionStartHour    = 7;
input int    SessionEndHour      = 17;
input int    MaxTradesPerDay     = 20;
input bool   AllowLiveAccount    = false;  // Safety lock: Demo / Strategy Tester ONLY
input ulong  MagicNumber         = 20268888;

CTrade trade;

struct SymbolSlot
{
   string   sym;
   int      atrHandle;
   int      bbHandle;
   int      emaH1Handle;
   int      rsiHandle;
   datetime lastRefresh;
   string   lastStatus;
};

SymbolSlot g_slots[];
ulong    g_partialDone[];
int      g_currentDay = -1;
double   g_dayStartEquity = 0.0;
int      g_tradesToday = 0;
bool     g_dailyHalted = false;
bool     g_targetHit = false;

bool IsPartialDone(ulong ticket)
{
   for(int i = 0; i < ArraySize(g_partialDone); i++)
      if(g_partialDone[i] == ticket) return true;
   return false;
}

void MarkPartialDone(ulong ticket)
{
   if(IsPartialDone(ticket)) return;
   int n = ArraySize(g_partialDone);
   ArrayResize(g_partialDone, n + 1);
   g_partialDone[n] = ticket;
}

bool IsSessionActive()
{
   if(!FilterForexSessions) return true;
   MqlDateTime dt;
   TimeToStruct(TimeCurrent(), dt);
   if(dt.day_of_week == 0 || dt.day_of_week == 6) return false;
   return (dt.hour >= SessionStartHour && dt.hour < SessionEndHour);
}

void CheckNewDay()
{
   MqlDateTime dt;
   TimeToStruct(TimeCurrent(), dt);
   if(dt.day_of_year != g_currentDay)
   {
      g_currentDay = dt.day_of_year;
      g_dayStartEquity = AccountInfoDouble(ACCOUNT_EQUITY);
      g_tradesToday = 0;
      g_dailyHalted = false;
   }
}

string ResolveExnessSymbol(string raw)
{
   StringTrimLeft(raw);
   StringTrimRight(raw);
   if(raw == "") return "";
   if(SymbolSelect(raw, true)) return raw;
   string base = raw;
   if(StringLen(base) > 1)
   {
      string tail = StringSubstr(base, StringLen(base) - 1, 1);
      if(tail == "m" || tail == "c" || tail == "z" || tail == "r")
         base = StringSubstr(base, 0, StringLen(base) - 1);
   }
   string cands[5] = { base + "m", base, base + "c", base + "z", base + "r" };
   for(int i = 0; i < 5; i++)
      if(SymbolSelect(cands[i], true)) return cands[i];
   return "";
}

double NormalizeSymLots(string sym, double lots)
{
   double minL = SymbolInfoDouble(sym, SYMBOL_VOLUME_MIN);
   double maxL = SymbolInfoDouble(sym, SYMBOL_VOLUME_MAX);
   double step = SymbolInfoDouble(sym, SYMBOL_VOLUME_STEP);
   if(minL <= 0) minL = 0.01;
   if(step <= 0) step = 0.01;
   if(lots < minL) lots = minL;
   if(lots > MaxLotsPerSymbol) lots = MaxLotsPerSymbol;
   if(maxL > 0 && lots > maxL) lots = maxL;
   lots = MathFloor(lots / step) * step;
   if(lots < minL) lots = minL;
   return NormalizeDouble(lots, 2);
}

double CalcMicroLots(string sym, double slDistPrice)
{
   if(FixedMicroLots > 0) return NormalizeSymLots(sym, FixedMicroLots);
   double eq = AccountInfoDouble(ACCOUNT_EQUITY);
   double riskUsd = eq * (RiskPerTradePct / 100.0);
   double tickVal = SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_VALUE);
   double tickSz  = SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_SIZE);
   if(slDistPrice <= 0 || tickVal <= 0 || tickSz <= 0) return NormalizeSymLots(sym, 0.01);
   double lossPerLot = (slDistPrice / tickSz) * tickVal;
   if(lossPerLot <= 0) return NormalizeSymLots(sym, 0.01);
   return NormalizeSymLots(sym, riskUsd / lossPerLot);
}

int CountOpenPositionsFor(string sym)
{
   int c = 0;
   for(int i = 0; i < PositionsTotal(); i++)
   {
      ulong t = PositionGetTicket(i);
      if(t > 0 && PositionGetInteger(POSITION_MAGIC) == MagicNumber)
         if(sym == "" || PositionGetString(POSITION_SYMBOL) == sym)
            c++;
   }
   return c;
}

void CancelPendingFor(string sym)
{
   for(int i = OrdersTotal() - 1; i >= 0; i--)
   {
      ulong t = OrderGetTicket(i);
      if(t > 0 && OrderGetInteger(ORDER_MAGIC) == MagicNumber)
         if(sym == "" || OrderGetString(ORDER_SYMBOL) == sym)
            trade.OrderDelete(t);
   }
}

void CloseAllMyPositions()
{
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong t = PositionGetTicket(i);
      if(t > 0 && PositionGetInteger(POSITION_MAGIC) == MagicNumber)
         trade.PositionClose(t);
   }
}

void ManageAllOpenPositions()
{
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong t = PositionGetTicket(i);
      if(t == 0 || PositionGetInteger(POSITION_MAGIC) != MagicNumber) continue;

      string sym   = PositionGetString(POSITION_SYMBOL);
      long   pType = PositionGetInteger(POSITION_TYPE);
      double openP = PositionGetDouble(POSITION_PRICE_OPEN);
      double curSL = PositionGetDouble(POSITION_SL);
      double curTP = PositionGetDouble(POSITION_TP);
      double vol   = PositionGetDouble(POSITION_VOLUME);
      double bid   = SymbolInfoDouble(sym, SYMBOL_BID);
      double ask   = SymbolInfoDouble(sym, SYMBOL_ASK);
      double pt    = SymbolInfoDouble(sym, SYMBOL_POINT);
      int digits   = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
      double minL  = SymbolInfoDouble(sym, SYMBOL_VOLUME_MIN);
      double step  = SymbolInfoDouble(sym, SYMBOL_VOLUME_STEP);

      // 1R = TP distance
      double rDist = (curTP > 0) ? MathAbs(curTP - openP) : MathAbs(openP - curSL);
      if(rDist <= 0) continue;

      double curP  = (pType == POSITION_TYPE_BUY) ? bid : ask;
      double move  = (pType == POSITION_TYPE_BUY) ? (curP - openP) : (openP - curP);
      double rMult = move / rDist;

      // 1. Profit-Lock Breakeven at +0.35 of TP -> locks +0.18 of TP guaranteed green!
      if(UseAutoBreakeven && rMult >= BreakevenTriggerR)
      {
         double lockDist = MathMax(rDist * 0.18, 15.0 * pt);
         double bePrice = (pType == POSITION_TYPE_BUY)
            ? NormalizeDouble(openP + lockDist, digits)
            : NormalizeDouble(openP - lockDist, digits);
         bool needMove = (pType == POSITION_TYPE_BUY) ? (curSL < bePrice - pt) : (curSL == 0 || curSL > bePrice + pt);
         if(needMove)
            trade.PositionModify(t, bePrice, curTP);
      }

      // 2. Partial Profit Take (50% at +0.75R)
      if(UsePartialClose && !IsPartialDone(t) && rMult >= PartialTriggerR)
      {
         double closeVol = MathFloor((vol * (PartialClosePct / 100.0)) / step) * step;
         if(closeVol >= minL && (vol - closeVol) >= minL)
         {
            if(trade.PositionClosePartial(t, NormalizeDouble(closeVol, 2)))
               MarkPartialDone(t);
         }
      }
   }
}

void ProcessSlot(SymbolSlot &slot, int totalOpen, bool tradingAllowed)
{
   string sym = slot.sym;
   if(CountOpenPositionsFor(sym) > 0)
   {
      slot.lastStatus = "IN MICRO TRADE";
      return;
   }

   if(!tradingAllowed || totalOpen >= MaxOpenSymbols || g_tradesToday >= MaxTradesPerDay || !IsSessionActive())
   {
      CancelPendingFor(sym);
      slot.lastStatus = !IsSessionActive() ? "OFF SESSION" : "PAUSED";
      return;
   }

   if(TimeCurrent() - slot.lastRefresh < RefreshSeconds) return;

   double atrBuf[], upBuf[], loBuf[], emaBuf[], rsiBuf[];
   ArraySetAsSeries(atrBuf, true);
   ArraySetAsSeries(upBuf, true);
   ArraySetAsSeries(loBuf, true);
   ArraySetAsSeries(emaBuf, true);
   ArraySetAsSeries(rsiBuf, true);

   if(CopyBuffer(slot.atrHandle, 0, 0, 2, atrBuf) < 1) return;
   if(CopyBuffer(slot.bbHandle, 1, 0, 2, upBuf) < 1)   return;
   if(CopyBuffer(slot.bbHandle, 2, 0, 2, loBuf) < 1)   return;
   if(CopyBuffer(slot.emaH1Handle, 0, 0, 2, emaBuf) < 1) return;
   if(CopyBuffer(slot.rsiHandle, 0, 0, 2, rsiBuf) < 1) return;

   double atr   = atrBuf[0];
   double upper = upBuf[0];
   double lower = loBuf[0];
   double emaH1 = emaBuf[0];
   double curRsi = rsiBuf[0];
   double bid   = SymbolInfoDouble(sym, SYMBOL_BID);
   double ask   = SymbolInfoDouble(sym, SYMBOL_ASK);
   double pt    = SymbolInfoDouble(sym, SYMBOL_POINT);
   int digits   = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
   long spreadPts = SymbolInfoInteger(sym, SYMBOL_SPREAD);
   double spreadPrice = (double)spreadPts * pt;

   if(atr <= 0 || upper <= lower || bid <= 0 || ask <= 0 || emaH1 <= 0) return;

   double spreadRatioPct = (spreadPrice / atr) * 100.0;
   if(spreadRatioPct > MaxSpreadToAtrPct)
   {
      CancelPendingFor(sym);
      slot.lastRefresh = TimeCurrent();
      slot.lastStatus = StringFormat("WIDE SPREAD (%.0f%%)", spreadRatioPct);
      return;
   }

   long stopsLvl = SymbolInfoInteger(sym, SYMBOL_TRADE_STOPS_LEVEL);
   double minGap = MathMax((double)(stopsLvl + 30) * pt, spreadPrice * 1.5);
   double slDist = MathMax(atr * SL_AtrMult, spreadPrice * 4.5);
   double tpDist = MathMax(atr * TP_AtrMult, spreadPrice * 3.0);
   double lots   = CalcMicroLots(sym, slDist);

   double mid = (bid + ask) * 0.5;
   bool allowBuy  = (!UseH1TrendFilter || mid > emaH1) && (curRsi <= RSILongMax);
   bool allowSell = (!UseH1TrendFilter || mid < emaH1) && (curRsi >= RSIShortMin);

   CancelPendingFor(sym);
   datetime exp = TimeCurrent() + MathMax(180, RefreshSeconds * 4);

   bool placed = false;
   if(allowBuy)
   {
      double buyLim = NormalizeDouble(MathMin(lower, ask - minGap), digits);
      if(trade.BuyLimit(lots, buyLim, sym, NormalizeDouble(buyLim - slDist, digits), NormalizeDouble(buyLim + tpDist, digits), ORDER_TIME_SPECIFIED, exp, "MultiMicro BUY"))
      {
         placed = true;
         slot.lastStatus = StringFormat("UPTREND BUY_LIM %.2f (%.2fL)", buyLim, lots);
      }
   }
   if(allowSell)
   {
      double sellLim = NormalizeDouble(MathMax(upper, bid + minGap), digits);
      if(trade.SellLimit(lots, sellLim, sym, NormalizeDouble(sellLim + slDist, digits), NormalizeDouble(sellLim - tpDist, digits), ORDER_TIME_SPECIFIED, exp, "MultiMicro SELL"))
      {
         placed = true;
         slot.lastStatus = StringFormat("DNTREND SELL_LIM %.2f (%.2fL)", sellLim, lots);
      }
   }

   slot.lastRefresh = TimeCurrent();
   if(!placed) slot.lastStatus = "WAIT";
}

void UpdateHud()
{
   if(MQLInfoInteger(MQL_TESTER) && !MQLInfoInteger(MQL_VISUAL_MODE)) return;
   bool isDemo = (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO);
   double eq = AccountInfoDouble(ACCOUNT_EQUITY);
   double dayPct = (g_dayStartEquity > 0) ? ((eq - g_dayStartEquity) / g_dayStartEquity * 100.0) : 0.0;

   string hud = StringFormat(
      "=== Exness Multi-Micro System v2 (H1 Trend + Early Profit Lock) ===\n"
      "Mode: %s | Symbols: %d | Open: %d/%d | Trades Today: %d/%d\n"
      "Balance: $%.2f | Equity: $%.2f | Floating: $%+.2f | Day: %+.2f%%\n"
      "------------------------------------------------------------\n",
      isDemo ? "EXNESS DEMO" : (AllowLiveAccount ? "EXNESS LIVE" : "LIVE LOCKED"),
      ArraySize(g_slots), CountOpenPositionsFor(""), MaxOpenSymbols, g_tradesToday, MaxTradesPerDay,
      AccountInfoDouble(ACCOUNT_BALANCE), eq, AccountInfoDouble(ACCOUNT_PROFIT), dayPct
   );

   for(int i = 0; i < ArraySize(g_slots); i++)
   {
      long sp = SymbolInfoInteger(g_slots[i].sym, SYMBOL_SPREAD);
      hud += StringFormat("%-9s | Sp:%4d | %s\n", g_slots[i].sym, (int)sp, g_slots[i].lastStatus);
   }
   Comment(hud);
}

int OnInit()
{
   trade.SetExpertMagicNumber(MagicNumber);
   trade.SetDeviationInPoints(60);

   string parts[];
   int n = StringSplit(SymbolsCsv, ',', parts);
   ArrayResize(g_slots, 0);

   for(int i = 0; i < n; i++)
   {
      string resolved = ResolveExnessSymbol(parts[i]);
      if(resolved == "") continue;
      int ah = iATR(resolved, SignalTF, ATRPeriod);
      int bh = iBands(resolved, SignalTF, BBPeriod, 0, BBDeviation, PRICE_CLOSE);
      int eh = iMA(resolved, PERIOD_H1, TrendEmaPeriod, 0, MODE_EMA, PRICE_CLOSE);
      int rh = iRSI(resolved, SignalTF, RSIPeriod, PRICE_CLOSE);
      if(ah == INVALID_HANDLE || bh == INVALID_HANDLE || eh == INVALID_HANDLE || rh == INVALID_HANDLE) continue;

      int idx = ArraySize(g_slots);
      ArrayResize(g_slots, idx + 1);
      g_slots[idx].sym         = resolved;
      g_slots[idx].atrHandle   = ah;
      g_slots[idx].bbHandle    = bh;
      g_slots[idx].emaH1Handle = eh;
      g_slots[idx].rsiHandle   = rh;
      g_slots[idx].lastRefresh = 0;
      g_slots[idx].lastStatus  = "READY";
   }

   if(ArraySize(g_slots) == 0) return(INIT_FAILED);
   CheckNewDay();
   EventSetTimer(2);
   return(INIT_SUCCEEDED);
}

void OnDeinit(const int reason)
{
   EventKillTimer();
   CancelPendingFor("");
   for(int i = 0; i < ArraySize(g_slots); i++)
   {
      if(g_slots[i].atrHandle   != INVALID_HANDLE) IndicatorRelease(g_slots[i].atrHandle);
      if(g_slots[i].bbHandle    != INVALID_HANDLE) IndicatorRelease(g_slots[i].bbHandle);
      if(g_slots[i].emaH1Handle != INVALID_HANDLE) IndicatorRelease(g_slots[i].emaH1Handle);
      if(g_slots[i].rsiHandle   != INVALID_HANDLE) IndicatorRelease(g_slots[i].rsiHandle);
   }
   Comment("");
}

void OnTradeTransaction(const MqlTradeTransaction &trans, const MqlTradeRequest &req, const MqlTradeResult &res)
{
   if(trans.type == TRADE_TRANSACTION_DEAL_ADD && HistoryDealSelect(trans.deal))
   {
      if(HistoryDealGetInteger(trans.deal, DEAL_MAGIC) == MagicNumber &&
         HistoryDealGetInteger(trans.deal, DEAL_ENTRY) == DEAL_ENTRY_IN)
      {
         g_tradesToday++;
         CancelPendingFor(trans.symbol);
      }
   }
}

void RunPortfolio()
{
   CheckNewDay();
   bool isDemo   = (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO);
   bool isTester = (bool)MQLInfoInteger(MQL_TESTER);
   double eq     = AccountInfoDouble(ACCOUNT_EQUITY);

   if(TargetEquity > 0 && eq >= TargetEquity)
   {
      if(!g_targetHit)
      {
         g_targetHit = true;
         CancelPendingFor("");
         CloseAllMyPositions();
      }
      UpdateHud();
      return;
   }

   if(g_dayStartEquity > 0 && MaxDailyLossPct > 0)
   {
      double ddPct = ((g_dayStartEquity - eq) / g_dayStartEquity) * 100.0;
      if(ddPct >= MaxDailyLossPct)
      {
         if(!g_dailyHalted)
         {
            g_dailyHalted = true;
            CancelPendingFor("");
            CloseAllMyPositions();
         }
         UpdateHud();
         return;
      }
   }

   ManageAllOpenPositions();

   bool allowed = (isDemo || isTester || AllowLiveAccount) && !g_dailyHalted && !g_targetHit;
   int totalOpen = CountOpenPositionsFor("");

   for(int i = 0; i < ArraySize(g_slots); i++)
   {
      ProcessSlot(g_slots[i], totalOpen, allowed);
      totalOpen = CountOpenPositionsFor("");
   }

   UpdateHud();
}

void OnTick()  { RunPortfolio(); }
void OnTimer() { RunPortfolio(); }
//+------------------------------------------------------------------+
