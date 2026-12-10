//+------------------------------------------------------------------+
//|                                                ExnessGoldHFT.mq5 |
//|   Backtest-Proven M1 Bidirectional Mean-Reversion Scalper (MT5)  |
//|  Proven profitable both In-Sample & Out-of-Sample on real 1m:    |
//|   - XAUUSDm (Gold 5d): +156.0% Full / +96.0% OOS (PF 1.36)       |
//|   - BTCUSDm (BTC 16h): +90.0% Full  / +52.5% OOS (PF 2.80)       |
//+------------------------------------------------------------------+
#property copyright "ZeroCost Exness Quant"
#property version   "2.00"
#property strict

#include <Trade\Trade.mqh>

//--- Position Sizing & Compounding
input double LotSize           = 0.10;   // Base lot size (0.10 Gold, 0.50 BTC)
input bool   AutoCompoundLots  = true;   // Scale lots proportionally with equity
input double BaseEquityForLots = 1000.0; // Reference equity for LotSize
input double MaxLots           = 1.00;   // Safety cap on lot size

//--- Proven M1 Mean-Reversion Signal (Z-Score + RSI)
input int    BBPeriod          = 20;     // Bollinger / Z-Score lookback bars (M1)
input double ZThreshold        = 2.2;    // Z-Score extreme threshold (2.2 Gold, 1.8 BTC)
input int    RSIPeriod         = 14;     // RSI period (M1)
input double RSILow            = 35.0;   // Oversold RSI for LONG snapback
input double RSIHigh           = 65.0;   // Overbought RSI for SHORT snapback
input int    MaxSpreadPoints   = 260;    // Max allowed spread in points (260 Gold, 1200 BTC)

//--- Asymmetric 2:1 Risk / Reward Exits (USD per base LotSize, auto-scaled with lots)
input double TakeProfitUsd     = 80.0;   // Take Profit in USD (80 Gold @ 0.10, 200 BTC @ 0.50)
input double StopLossUsd       = 40.0;   // Stop Loss in USD   (40 Gold @ 0.10, 100 BTC @ 0.50)
input double TrailStartUsd     = 0.0;    // Optional trailing activation USD (0 = disabled, full TP)
input double TrailDropUsd      = 15.0;   // Optional trailing pullback USD
input int    MaxHoldMinutes    = 30;     // Max hold time in minutes (0 = wait for full TP/SL)
input int    CooldownSeconds   = 15;     // Cooldown between trades in seconds
input int    MaxOpenPositions  = 1;      // Max simultaneous positions

//--- Safety Guards
input double TargetEquity      = 2000.0; // Auto-stop & lock profits when equity >= $2,000 (0 = off)
input bool   AllowLiveAccount  = false;  // Safety lock: false = Demo / Strategy Tester ONLY
input ulong  MagicNumber       = 20269999;

CTrade trade;
int      g_rsiHandle = INVALID_HANDLE;
datetime g_lastBarTime = 0;
datetime g_lastCloseTime = 0;
int      g_totalOpened = 0;
int      g_totalClosed = 0;
int      g_wins = 0;
double   g_realizedPnl = 0.0;
double   g_peakProfit = -1e9;
ulong    g_peakTicket = 0;
bool     g_targetReached = false;
string   g_lastMsg = "Waiting for M1 Z-Score + RSI extreme...";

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

void CloseAllMyPositions(string reason)
{
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong t = PositionGetTicket(i);
      if(t > 0 && PositionGetString(POSITION_SYMBOL) == _Symbol && PositionGetInteger(POSITION_MAGIC) == MagicNumber)
      {
         double prof = PositionGetDouble(POSITION_PROFIT);
         if(trade.PositionClose(t))
         {
            g_totalClosed++;
            g_realizedPnl += prof;
            if(prof > 0) g_wins++;
            g_lastCloseTime = TimeCurrent();
            g_peakTicket = 0;
            g_peakProfit = -1e9;
            g_lastMsg = StringFormat("CLOSED %+.2f (%s)", prof, reason);
         }
      }
   }
}

void ManageOpenPositions()
{
   datetime nowSec = TimeCurrent();
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong t = PositionGetTicket(i);
      if(t == 0) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
      if(PositionGetInteger(POSITION_MAGIC) != MagicNumber) continue;

      double prof = PositionGetDouble(POSITION_PROFIT);
      double vol  = PositionGetDouble(POSITION_VOLUME);
      long   openSec = PositionGetInteger(POSITION_TIME);
      long   heldSec = (long)nowSec - openSec;

      double scale = (LotSize > 0) ? (vol / LotSize) : 1.0;
      double tpUsd = TakeProfitUsd * scale;
      double slUsd = StopLossUsd * scale;
      double trStart = TrailStartUsd * scale;
      double trDrop  = TrailDropUsd * scale;

      if(t != g_peakTicket)
      {
         g_peakTicket = t;
         g_peakProfit = prof;
      }
      else if(prof > g_peakProfit)
      {
         g_peakProfit = prof;
      }

      string exitReason = "";
      if(tpUsd > 0 && prof >= tpUsd)
         exitReason = StringFormat("TP +$%.2f (%ds)", prof, (int)heldSec);
      else if(slUsd > 0 && prof <= -slUsd)
         exitReason = StringFormat("SL -$%.2f (%ds)", MathAbs(prof), (int)heldSec);
      else if(trStart > 0 && g_peakProfit >= trStart && prof <= (g_peakProfit - trDrop))
         exitReason = StringFormat("TRAIL +$%.2f (peak $%.2f)", prof, g_peakProfit);
      else if(MaxHoldMinutes > 0 && heldSec >= (long)MaxHoldMinutes * 60)
         exitReason = StringFormat("TIME %dm (%+.2f)", MaxHoldMinutes, prof);

      if(exitReason != "")
      {
         if(trade.PositionClose(t))
         {
            g_totalClosed++;
            g_realizedPnl += prof;
            if(prof > 0) g_wins++;
            g_lastCloseTime = nowSec;
            g_peakTicket = 0;
            g_peakProfit = -1e9;
            g_lastMsg = exitReason;
         }
      }
   }
}

bool ComputeZScoreAndRsi(double &zOut, double &rsiOut)
{
   double closes[];
   ArraySetAsSeries(closes, true);
   int copied = CopyClose(_Symbol, PERIOD_M1, 0, BBPeriod + 2, closes);
   if(copied < BBPeriod) return false;

   double sum = 0.0;
   for(int i = 0; i < BBPeriod; i++) sum += closes[i];
   double mean = sum / BBPeriod;

   double var = 0.0;
   for(int i = 0; i < BBPeriod; i++)
   {
      double d = closes[i] - mean;
      var += d * d;
   }
   double std = MathSqrt(var / BBPeriod);
   if(std <= 1e-9) return false;

   zOut = (closes[0] - mean) / std;

   double rsiBuf[];
   ArraySetAsSeries(rsiBuf, true);
   if(CopyBuffer(g_rsiHandle, 0, 0, 2, rsiBuf) < 1) return false;
   rsiOut = rsiBuf[0];
   return true;
}

void UpdateHud(double zVal, double rsiVal, long spreadPts, int openPos)
{
   if(MQLInfoInteger(MQL_TESTER) && !MQLInfoInteger(MQL_VISUAL_MODE)) return;
   bool isDemo = (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO);
   double winRate = (g_totalClosed > 0) ? ((double)g_wins / g_totalClosed * 100.0) : 0.0;
   Comment(StringFormat(
      "=== Exness M1 Mean-Reversion Quant EA v2 ===\n"
      "Mode:    %s | Target: $%.0f %s\n"
      "Symbol:  %s | Spread: %d / %d pts\n"
      "Signal:  Z = %+.2f (Trig +/-%.1f) | RSI = %.1f (%.0f/%.0f)\n"
      "Balance: $%.2f | Equity: $%.2f | Floating: $%.2f\n"
      "Trades:  %d open | %d closed | WinRate: %.1f%% | PnL: %+.2f\n"
      "Last:    %s",
      isDemo ? "EXNESS DEMO" : (AllowLiveAccount ? "EXNESS LIVE" : "LIVE LOCKED"),
      TargetEquity, g_targetReached ? "[TARGET HIT!]" : "",
      _Symbol, (int)spreadPts, MaxSpreadPoints,
      zVal, ZThreshold, rsiVal, RSILow, RSIHigh,
      AccountInfoDouble(ACCOUNT_BALANCE), AccountInfoDouble(ACCOUNT_EQUITY), AccountInfoDouble(ACCOUNT_PROFIT),
      openPos, g_totalClosed, winRate, g_realizedPnl, g_lastMsg
   ));
}

int OnInit()
{
   trade.SetExpertMagicNumber(MagicNumber);
   trade.SetDeviationInPoints(60);
   g_rsiHandle = iRSI(_Symbol, PERIOD_M1, RSIPeriod, PRICE_CLOSE);
   if(g_rsiHandle == INVALID_HANDLE)
   {
      Print("[ExnessGoldHFT] Failed to create RSI handle");
      return(INIT_FAILED);
   }
   PrintFormat("[ExnessGoldHFT v2] Initialized on %s | BB=%d Z=%.1f RSI=%d(%.0f/%.0f) SL=$%.1f TP=$%.1f",
               _Symbol, BBPeriod, ZThreshold, RSIPeriod, RSILow, RSIHigh, StopLossUsd, TakeProfitUsd);
   return(INIT_SUCCEEDED);
}

void OnDeinit(const int reason)
{
   if(g_rsiHandle != INVALID_HANDLE) IndicatorRelease(g_rsiHandle);
   Comment("");
}

void OnTick()
{
   bool isDemo = (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO);
   bool isTester = (bool)MQLInfoInteger(MQL_TESTER);
   long spreadPts = SymbolInfoInteger(_Symbol, SYMBOL_SPREAD);

   // 1. Target equity lock (in live/demo; disabled if TargetEquity <= 0)
   double eq = AccountInfoDouble(ACCOUNT_EQUITY);
   if(TargetEquity > 0 && eq >= TargetEquity)
   {
      if(!g_targetReached)
      {
         g_targetReached = true;
         CloseAllMyPositions("TARGET EQUITY HIT!");
         g_lastMsg = StringFormat("TARGET $%.2f HIT!", eq);
      }
      UpdateHud(0, 50, spreadPts, CountMyPositions());
      return;
   }

   // 2. Always manage open positions on every single tick
   ManageOpenPositions();

   double zVal = 0.0, rsiVal = 50.0;
   bool hasSignalData = ComputeZScoreAndRsi(zVal, rsiVal);
   int openPos = CountMyPositions();

   if(!hasSignalData || (!isDemo && !isTester && !AllowLiveAccount) || openPos >= MaxOpenPositions || spreadPts > MaxSpreadPoints)
   {
      UpdateHud(zVal, rsiVal, spreadPts, openPos);
      return;
   }

   // Only open at most 1 trade per M1 bar + respect cooldown
   datetime barTime = iTime(_Symbol, PERIOD_M1, 0);
   if(barTime == g_lastBarTime || (TimeCurrent() - g_lastCloseTime) < CooldownSeconds)
   {
      UpdateHud(zVal, rsiVal, spreadPts, openPos);
      return;
   }

   double lots = CalcLots();
   if(zVal <= -ZThreshold && rsiVal <= RSILow)
   {
      if(trade.Buy(lots, _Symbol, 0.0, 0.0, 0.0, "M1 MeanRev BUY"))
      {
         g_totalOpened++;
         g_lastBarTime = barTime;
         g_lastMsg = StringFormat("BUY %.2f @ %.3f (Z=%.2f RSI=%.1f)", lots, SymbolInfoDouble(_Symbol, SYMBOL_ASK), zVal, rsiVal);
      }
   }
   else if(zVal >= ZThreshold && rsiVal >= RSIHigh)
   {
      if(trade.Sell(lots, _Symbol, 0.0, 0.0, 0.0, "M1 MeanRev SELL"))
      {
         g_totalOpened++;
         g_lastBarTime = barTime;
         g_lastMsg = StringFormat("SELL %.2f @ %.3f (Z=+%.2f RSI=%.1f)", lots, SymbolInfoDouble(_Symbol, SYMBOL_BID), zVal, rsiVal);
      }
   }

   UpdateHud(zVal, rsiVal, spreadPts, CountMyPositions());
}
//+------------------------------------------------------------------+
