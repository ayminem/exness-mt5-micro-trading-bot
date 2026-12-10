//+------------------------------------------------------------------+
//|                                          ExnessGoldProSystem.mq5 |
//|     Full Automated Exness Gold (XAUUSD) Pending-Order System     |
//|  Bypasses home-PC latency by resting broker-side BUY_LIMIT &     |
//|  SELL_LIMIT orders at Liquidity Sweep / Z-Score extremes with    |
//|  server-side SL & TP, London/NY session filters, auto-breakeven, |
//|  partial TP, dynamic risk compounding, and daily DD protection.  |
//+------------------------------------------------------------------+
#property copyright "ZeroCost Exness Quant"
#property version   "1.00"
#property strict

#include <Trade\Trade.mqh>

//--- 1. Risk & Compounding
input double RiskPercent         = 3.0;    // Risk % of equity per trade (compounding)
input double FixedLots           = 0.0;    // >0 overrides RiskPercent with fixed lot size
input double MaxLots             = 1.00;   // Hard cap on lot size
input double MaxDailyLossPct     = 10.0;   // Daily loss circuit breaker (%)
input double TargetEquity        = 2000.0; // Auto-stop & lock profits at equity target (0 = off)

//--- 2. Execution & Signal Geometry (Broker-Side Pending Orders)
input ENUM_TIMEFRAMES SignalTF   = PERIOD_M5; // Execution timeframe (M1 or M5)
input int    BBPeriod            = 20;     // Bollinger / Liquidity Band lookback
input double BBDeviation         = 2.2;    // Standard deviations for resting LIMIT orders
input int    ATRPeriod           = 14;     // ATR period for volatility-scaled SL/TP
input double SL_AtrMult          = 1.6;    // Stop-Loss = 1.6 x ATR (floored >= 4x spread)
input double TP_AtrMult          = 3.2;    // Take-Profit = 3.2 x ATR (2:1 Risk-Reward)
input int    RefreshSeconds      = 30;     // Re-center resting LIMIT orders every 30s

//--- 3. Trade Management (Server-Side Breakeven + Partial Close)
input bool   UseAutoBreakeven    = true;   // Move SL to breakeven at +1.0R
input double BreakevenTriggerR   = 1.0;    // Profit multiple of SL distance to trigger BE
input bool   UsePartialClose     = true;   // Take 50% profit at +1.2R
input double PartialTriggerR     = 1.2;    // Profit multiple of SL distance for partial close
input double PartialClosePct     = 50.0;   // % of volume to close at PartialTriggerR

//--- 4. Session & Spread Filters (London + NY Kill Zones)
input bool   UseSessionFilter    = true;   // Trade ONLY London & NY high-liquidity kill zones
input int    LondonStartHour     = 7;      // London Kill Zone Start (Server/UTC hour)
input int    LondonEndHour       = 11;     // London Kill Zone End
input int    NYStartHour         = 12;     // New York Kill Zone Start (Server/UTC hour)
input int    NYEndHour           = 17;     // New York Kill Zone End
input int    MaxSpreadPoints     = 240;    // Max allowed spread (240 Standard XAUUSDm, 70 Raw)
input int    MaxTradesPerDay     = 12;     // Daily cap to prevent overtrading chop

//--- 5. Safety Guards
input bool   AllowLiveAccount    = false;  // Safety lock: false = Demo / Strategy Tester ONLY
input ulong  MagicNumber         = 20265555;

CTrade trade;
int      g_atrHandle = INVALID_HANDLE;
int      g_bbHandle  = INVALID_HANDLE;
datetime g_lastPendingUpdate = 0;
int      g_currentDay = -1;
double   g_dayStartEquity = 0.0;
int      g_tradesToday = 0;
bool     g_dailyHalted = false;
bool     g_targetHit = false;
ulong    g_partialDoneTickets[];
string   g_statusMsg = "Initializing...";

bool IsPartialDone(ulong ticket)
{
   for(int i = 0; i < ArraySize(g_partialDoneTickets); i++)
      if(g_partialDoneTickets[i] == ticket) return true;
   return false;
}

void MarkPartialDone(ulong ticket)
{
   if(IsPartialDone(ticket)) return;
   int n = ArraySize(g_partialDoneTickets);
   ArrayResize(g_partialDoneTickets, n + 1);
   g_partialDoneTickets[n] = ticket;
}

bool IsInKillZone()
{
   if(!UseSessionFilter) return true;
   MqlDateTime dt;
   TimeToStruct(TimeCurrent(), dt);
   if(dt.day_of_week == 0 || dt.day_of_week == 6) return false;
   bool london = (dt.hour >= LondonStartHour && dt.hour < LondonEndHour);
   bool ny     = (dt.hour >= NYStartHour && dt.hour < NYEndHour);
   return (london || ny);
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

double NormalizeVolume(double lots)
{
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

double CalcRiskLots(double slDistPrice)
{
   if(FixedLots > 0) return NormalizeVolume(FixedLots);
   double eq = AccountInfoDouble(ACCOUNT_EQUITY);
   double riskUsd = eq * (RiskPercent / 100.0);
   double tickVal = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE);
   double tickSz  = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
   if(slDistPrice <= 0 || tickVal <= 0 || tickSz <= 0) return NormalizeVolume(0.01);
   double lossPerLot = (slDistPrice / tickSz) * tickVal;
   if(lossPerLot <= 0) return NormalizeVolume(0.01);
   return NormalizeVolume(riskUsd / lossPerLot);
}

int CountMyPositions()
{
   int c = 0;
   for(int i = 0; i < PositionsTotal(); i++)
   {
      ulong t = PositionGetTicket(i);
      if(t > 0 && PositionGetString(POSITION_SYMBOL) == _Symbol && PositionGetInteger(POSITION_MAGIC) == MagicNumber)
         c++;
   }
   return c;
}

void CancelAllMyPendingOrders()
{
   for(int i = OrdersTotal() - 1; i >= 0; i--)
   {
      ulong t = OrderGetTicket(i);
      if(t > 0 && OrderGetString(ORDER_SYMBOL) == _Symbol && OrderGetInteger(ORDER_MAGIC) == MagicNumber)
      {
         trade.OrderDelete(t);
      }
   }
}

void CloseAllMyPositions()
{
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong t = PositionGetTicket(i);
      if(t > 0 && PositionGetString(POSITION_SYMBOL) == _Symbol && PositionGetInteger(POSITION_MAGIC) == MagicNumber)
      {
         trade.PositionClose(t);
      }
   }
}

void ManageOpenPositions()
{
   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double pt  = SymbolInfoDouble(_Symbol, SYMBOL_POINT);
   int digits = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
   double minL = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN);
   double step = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_STEP);

   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong t = PositionGetTicket(i);
      if(t == 0) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
      if(PositionGetInteger(POSITION_MAGIC) != MagicNumber) continue;

      long   pType = PositionGetInteger(POSITION_TYPE);
      double openP = PositionGetDouble(POSITION_PRICE_OPEN);
      double curSL = PositionGetDouble(POSITION_SL);
      double curTP = PositionGetDouble(POSITION_TP);
      double vol   = PositionGetDouble(POSITION_VOLUME);

      // Estimate initial R from TP distance (since TP = 2 * SL) or SL distance
      double rDist = (curTP > 0) ? MathAbs(curTP - openP) * 0.5 : MathAbs(openP - curSL);
      if(rDist <= 0) continue;

      double curP  = (pType == POSITION_TYPE_BUY) ? bid : ask;
      double move  = (pType == POSITION_TYPE_BUY) ? (curP - openP) : (openP - curP);
      double rMult = move / rDist;

      // 1. Auto-Breakeven at +1.0R
      if(UseAutoBreakeven && rMult >= BreakevenTriggerR)
      {
         double bePrice = (pType == POSITION_TYPE_BUY)
            ? NormalizeDouble(openP + 20 * pt, digits)
            : NormalizeDouble(openP - 20 * pt, digits);
         bool needMove = (pType == POSITION_TYPE_BUY) ? (curSL < openP) : (curSL == 0 || curSL > openP);
         if(needMove)
         {
            if(trade.PositionModify(t, bePrice, curTP))
               g_statusMsg = StringFormat("Moved #%I64u SL to Breakeven (%.2f)", t, bePrice);
         }
      }

      // 2. Partial Profit Close (50% at +1.2R)
      if(UsePartialClose && !IsPartialDone(t) && rMult >= PartialTriggerR)
      {
         double closeVol = MathFloor((vol * (PartialClosePct / 100.0)) / step) * step;
         if(closeVol >= minL && (vol - closeVol) >= minL)
         {
            if(trade.PositionClosePartial(t, NormalizeDouble(closeVol, 2)))
            {
               MarkPartialDone(t);
               g_statusMsg = StringFormat("Partial TP closed %.2f lots on #%I64u (+%.1fR)", closeVol, t, rMult);
            }
         }
      }
   }
}

void SyncBrokerPendingOrders()
{
   double atrBuf[], upBuf[], loBuf[];
   ArraySetAsSeries(atrBuf, true);
   ArraySetAsSeries(upBuf, true);
   ArraySetAsSeries(loBuf, true);

   if(CopyBuffer(g_atrHandle, 0, 0, 2, atrBuf) < 1) return;
   if(CopyBuffer(g_bbHandle, 1, 0, 2, upBuf) < 1) return;
   if(CopyBuffer(g_bbHandle, 2, 0, 2, loBuf) < 1) return;

   double atr = atrBuf[0];
   double upper = upBuf[0];
   double lower = loBuf[0];
   if(atr <= 0 || upper <= lower) return;

   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double pt  = SymbolInfoDouble(_Symbol, SYMBOL_POINT);
   int digits = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
   long spreadPts = SymbolInfoInteger(_Symbol, SYMBOL_SPREAD);
   long stopsLvl  = SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL);
   double minGap  = MathMax((double)(stopsLvl + 50) * pt, (double)spreadPts * pt * 1.5);

   double slDist = MathMax(atr * SL_AtrMult, (double)spreadPts * pt * 4.0);
   double tpDist = MathMax(atr * TP_AtrMult, slDist * 2.0);
   double lots   = CalcRiskLots(slDist);

   double buyLimitPrice  = NormalizeDouble(MathMin(lower, ask - minGap), digits);
   double sellLimitPrice = NormalizeDouble(MathMax(upper, bid + minGap), digits);

   // Cancel previous pending orders and place fresh server-side LIMIT orders
   CancelAllMyPendingOrders();

   double buySL  = NormalizeDouble(buyLimitPrice - slDist, digits);
   double buyTP  = NormalizeDouble(buyLimitPrice + tpDist, digits);
   double sellSL = NormalizeDouble(sellLimitPrice + slDist, digits);
   double sellTP = NormalizeDouble(sellLimitPrice - tpDist, digits);

   datetime expiry = TimeCurrent() + MathMax(120, RefreshSeconds * 4);
   bool bOk = trade.BuyLimit(lots, buyLimitPrice, _Symbol, buySL, buyTP, ORDER_TIME_SPECIFIED, expiry, "GoldPro BUY_LIM");
   bool sOk = trade.SellLimit(lots, sellLimitPrice, _Symbol, sellSL, sellTP, ORDER_TIME_SPECIFIED, expiry, "GoldPro SELL_LIM");

   if(bOk || sOk)
   {
      g_lastPendingUpdate = TimeCurrent();
      g_statusMsg = StringFormat("Resting %.2fL: BUY_LIM %.2f / SELL_LIM %.2f (SL $%.2f / TP $%.2f)",
                                 lots, buyLimitPrice, sellLimitPrice, slDist, tpDist);
   }
}

void UpdateHud(long spreadPts, bool inSession, int openPos)
{
   if(MQLInfoInteger(MQL_TESTER) && !MQLInfoInteger(MQL_VISUAL_MODE)) return;
   bool isDemo = (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO);
   double eq = AccountInfoDouble(ACCOUNT_EQUITY);
   double dayPnlPct = (g_dayStartEquity > 0) ? ((eq - g_dayStartEquity) / g_dayStartEquity * 100.0) : 0.0;
   Comment(StringFormat(
      "=== Exness Gold Pro Pending-Order System ===\n"
      "Mode:     %s | Session: %s | Target: $%.0f %s\n"
      "Symbol:   %s | Spread: %d / %d pts | Daily PnL: %+.2f%%\n"
      "Balance:  $%.2f | Equity: $%.2f | Open Pos: %d | Trades Today: %d/%d\n"
      "Status:   %s",
      isDemo ? "EXNESS DEMO" : (AllowLiveAccount ? "EXNESS LIVE" : "LIVE LOCKED"),
      inSession ? "KILL ZONE ACTIVE" : "OUTSIDE SESSION (PAUSED)",
      TargetEquity, g_targetHit ? "[HIT!]" : "",
      _Symbol, (int)spreadPts, MaxSpreadPoints, dayPnlPct,
      AccountInfoDouble(ACCOUNT_BALANCE), eq, openPos, g_tradesToday, MaxTradesPerDay,
      g_statusMsg
   ));
}

int OnInit()
{
   trade.SetExpertMagicNumber(MagicNumber);
   trade.SetDeviationInPoints(50);
   g_atrHandle = iATR(_Symbol, SignalTF, ATRPeriod);
   g_bbHandle  = iBands(_Symbol, SignalTF, BBPeriod, 0, BBDeviation, PRICE_CLOSE);
   if(g_atrHandle == INVALID_HANDLE || g_bbHandle == INVALID_HANDLE)
   {
      Print("[ExnessGoldProSystem] Failed to create ATR/BB handles");
      return(INIT_FAILED);
   }
   CheckNewDay();
   PrintFormat("[ExnessGoldProSystem] Started on %s | Risk=%.1f%% | KillZones=%d-%d & %d-%d UTC | MaxSpread=%d",
               _Symbol, RiskPercent, LondonStartHour, LondonEndHour, NYStartHour, NYEndHour, MaxSpreadPoints);
   return(INIT_SUCCEEDED);
}

void OnDeinit(const int reason)
{
   CancelAllMyPendingOrders();
   if(g_atrHandle != INVALID_HANDLE) IndicatorRelease(g_atrHandle);
   if(g_bbHandle != INVALID_HANDLE) IndicatorRelease(g_bbHandle);
   Comment("");
}

void OnTradeTransaction(const MqlTradeTransaction &trans, const MqlTradeRequest &req, const MqlTradeResult &res)
{
   if(trans.type == TRADE_TRANSACTION_DEAL_ADD && trans.symbol == _Symbol)
   {
      if(HistoryDealSelect(trans.deal))
      {
         if(HistoryDealGetInteger(trans.deal, DEAL_MAGIC) == MagicNumber &&
            HistoryDealGetInteger(trans.deal, DEAL_ENTRY) == DEAL_ENTRY_IN)
         {
            g_tradesToday++;
            // One-Cancels-Other (OCO): cancel opposite resting limit order immediately
            CancelAllMyPendingOrders();
         }
      }
   }
}

void OnTick()
{
   CheckNewDay();
   bool isDemo = (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO);
   bool isTester = (bool)MQLInfoInteger(MQL_TESTER);
   long spreadPts = SymbolInfoInteger(_Symbol, SYMBOL_SPREAD);
   double eq = AccountInfoDouble(ACCOUNT_EQUITY);

   // 1. Target equity lock
   if(TargetEquity > 0 && eq >= TargetEquity)
   {
      if(!g_targetHit)
      {
         g_targetHit = true;
         CancelAllMyPendingOrders();
         CloseAllMyPositions();
         g_statusMsg = StringFormat("TARGET EQUITY $%.2f REACHED!", eq);
      }
      UpdateHud(spreadPts, false, CountMyPositions());
      return;
   }

   // 2. Daily drawdown circuit breaker
   if(g_dayStartEquity > 0 && MaxDailyLossPct > 0)
   {
      double ddPct = ((g_dayStartEquity - eq) / g_dayStartEquity) * 100.0;
      if(ddPct >= MaxDailyLossPct)
      {
         if(!g_dailyHalted)
         {
            g_dailyHalted = true;
            CancelAllMyPendingOrders();
            CloseAllMyPositions();
            g_statusMsg = StringFormat("Daily DD limit (%.1f%%) hit — paused until tomorrow", ddPct);
         }
         UpdateHud(spreadPts, false, CountMyPositions());
         return;
      }
   }

   // 3. Manage open positions (auto-breakeven & partial TP)
   int openPos = CountMyPositions();
   if(openPos > 0)
   {
      ManageOpenPositions();
      UpdateHud(spreadPts, IsInKillZone(), openPos);
      return;
   }

   // 4. Session, spread, safety & daily cap gates
   bool inSession = IsInKillZone();
   if((!isDemo && !isTester && !AllowLiveAccount) || !inSession || spreadPts > MaxSpreadPoints || g_tradesToday >= MaxTradesPerDay)
   {
      if(OrdersTotal() > 0) CancelAllMyPendingOrders();
      if(!inSession) g_statusMsg = "Outside London/NY Kill Zones — waiting...";
      else if(spreadPts > MaxSpreadPoints) g_statusMsg = StringFormat("Spread too wide (%d > %d pts)", (int)spreadPts, MaxSpreadPoints);
      UpdateHud(spreadPts, inSession, 0);
      return;
   }

   // 5. Place / refresh broker-side pending LIMIT orders every RefreshSeconds
   if(TimeCurrent() - g_lastPendingUpdate >= RefreshSeconds)
   {
      SyncBrokerPendingOrders();
   }

   UpdateHud(spreadPts, inSession, 0);
}
//+------------------------------------------------------------------+
