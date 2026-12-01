/**
 * TokenDeflationPlanner: Forward-looking price trajectory and purchasing power curve
 *
 * Models the empirical ~70-75% annual deflation rate in intelligence token costs.
 * Allows Orchize to plan around falling prices:
 * 1. Forecasts model price curves across 3, 6, 12, and 24-month horizons.
 * 2. Predicts the Commoditization Epoch when frontier models drop into the commodity tier.
 * 3. Expands purchasing power for fixed budgets (e.g., $20/month codex budget buys 3.3x more work next year).
 * 4. Dynamically shifts Pareto efficiency thresholds so Orchize naturally routes to more capable
 *    models as their price-to-power ratio improves without increasing dollar spend.
 */

export interface ModelPriceSnapshot {
  modelId: string;
  provider: string;
  displayName: string;
  currentInputCostPerMillionUsd: number;
  currentOutputCostPerMillionUsd: number;
  overallPowerScore: number; // 0.0 - 1.0 from BenchmarkScoreTable
}

export interface DeflationForecastPoint {
  horizonMonths: number;
  targetDate: string;
  deflationFactor: number;
  inputCostPerMillionUsd: number;
  outputCostPerMillionUsd: number;
  costToScoreRatio: number;
  isCommoditized: boolean; // Cost < $0.50 per 1M tokens ($0.0005 / 1k tokens)
}

export interface ModelDeflationTrajectory {
  modelId: string;
  provider: string;
  displayName: string;
  currentCostPerMillionUsd: number;
  currentCostToScoreRatio: number;
  commoditizationHorizonMonths?: number;
  commoditizationDate?: string;
  forecastPoints: DeflationForecastPoint[];
}

export interface BudgetPurchasingPowerProjection {
  monthlyBudgetUsd: number;
  horizons: Array<{
    horizonMonths: number;
    targetDate: string;
    effectivePurchasingPowerMultiplier: number;
    equivalentMonthlyTokens: number;
    estimatedRoutineTasksPerMonth: number;
    estimatedFrontierTasksPerMonth: number;
  }>;
}

export interface DeflationPlanReport {
  annualDeflationRate: number; // e.g. 0.70 for 70% annual decline
  baseDate: string;
  models: ModelDeflationTrajectory[];
  budgetProjection: BudgetPurchasingPowerProjection;
  routingAdjustmentInsight: string;
}

export class TokenDeflationPlanner {
  // Historical annualized token cost deflation rate (~70% per year)
  private readonly annualDeflationRate: number;
  private readonly baseDate: Date;

  constructor(annualDeflationRate: number = 0.70, baseDate: Date = new Date()) {
    this.annualDeflationRate = Math.max(0.1, Math.min(0.95, annualDeflationRate));
    this.baseDate = baseDate;
  }

  /**
   * Calculates the deflation multiplier for a given horizon in months.
   * Deflation formula: (1 - annualDeflationRate) ^ (months / 12)
   */
  calculateDeflationMultiplier(horizonMonths: number): number {
    const years = horizonMonths / 12;
    const remainingRatio = 1 - this.annualDeflationRate;
    return Math.pow(remainingRatio, years);
  }

  /**
   * Projects a single model's price trajectory across standard horizons (3, 6, 12, 24 months).
   */
  projectModelTrajectory(model: ModelPriceSnapshot): ModelDeflationTrajectory {
    const standardHorizons = [3, 6, 12, 24];
    const avgCurrentCost = (model.currentInputCostPerMillionUsd + model.currentOutputCostPerMillionUsd) / 2;
    const currentCostToScoreRatio = avgCurrentCost / Math.max(model.overallPowerScore, 0.01);

    const forecastPoints: DeflationForecastPoint[] = standardHorizons.map((months) => {
      const multiplier = this.calculateDeflationMultiplier(months);
      const targetDate = new Date(this.baseDate);
      targetDate.setMonth(targetDate.getMonth() + months);

      const inputCost = Math.round(model.currentInputCostPerMillionUsd * multiplier * 1000) / 1000;
      const outputCost = Math.round(model.currentOutputCostPerMillionUsd * multiplier * 1000) / 1000;
      const avgCost = (inputCost + outputCost) / 2;
      const costToScore = Math.round((avgCost / Math.max(model.overallPowerScore, 0.01)) * 1000) / 1000;
      const isCommoditized = avgCost <= 0.50; // Under $0.50/M tokens

      return {
        horizonMonths: months,
        targetDate: targetDate.toISOString().slice(0, 10),
        deflationFactor: Math.round(multiplier * 1000) / 1000,
        inputCostPerMillionUsd: inputCost,
        outputCostPerMillionUsd: outputCost,
        costToScoreRatio: costToScore,
        isCommoditized
      };
    });

    // Determine commoditization horizon
    let commoditizationMonths: number | undefined;
    let commoditizationDate: string | undefined;

    if (avgCurrentCost <= 0.50) {
      commoditizationMonths = 0;
      commoditizationDate = this.baseDate.toISOString().slice(0, 10);
    } else {
      // Find months until avgCurrentCost * ((1 - rate) ^ (m/12)) <= 0.50
      // m = 12 * ln(0.50 / avgCurrentCost) / ln(1 - rate)
      const remainingRatio = 1 - this.annualDeflationRate;
      const targetRatio = 0.50 / avgCurrentCost;
      if (targetRatio < 1) {
        const months = 12 * (Math.log(targetRatio) / Math.log(remainingRatio));
        commoditizationMonths = Math.max(1, Math.round(months));
        const commDate = new Date(this.baseDate);
        commDate.setMonth(commDate.getMonth() + commoditizationMonths);
        commoditizationDate = commDate.toISOString().slice(0, 10);
      }
    }

    return {
      modelId: model.modelId,
      provider: model.provider,
      displayName: model.displayName,
      currentCostPerMillionUsd: Math.round(avgCurrentCost * 1000) / 1000,
      currentCostToScoreRatio: Math.round(currentCostToScoreRatio * 1000) / 1000,
      commoditizationHorizonMonths: commoditizationMonths,
      commoditizationDate,
      forecastPoints
    };
  }

  /**
   * Projects purchasing power expansion for a fixed budget (e.g., $20/month codex budget).
   */
  projectBudgetPurchasingPower(monthlyBudgetUsd: number): BudgetPurchasingPowerProjection {
    const horizons = [0, 3, 6, 12, 24];
    const avgBlendedCostPerMillionTokensCurrent = 3.00; // ~$3.00/M blended baseline

    const projections = horizons.map((months) => {
      const multiplier = this.calculateDeflationMultiplier(months);
      const purchasingPowerMultiplier = Math.round((1 / multiplier) * 100) / 100;
      const targetDate = new Date(this.baseDate);
      targetDate.setMonth(targetDate.getMonth() + months);

      const effectiveCostPerMillion = avgBlendedCostPerMillionTokensCurrent * multiplier;
      const equivalentMonthlyTokens = Math.round((monthlyBudgetUsd / effectiveCostPerMillion) * 1_000_000);
      
      // Typical routine task uses ~3,000 tokens; typical frontier task uses ~25,000 tokens
      const estimatedRoutineTasks = Math.round(equivalentMonthlyTokens / 3_000);
      const estimatedFrontierTasks = Math.round(equivalentMonthlyTokens / 25_000);

      return {
        horizonMonths: months,
        targetDate: targetDate.toISOString().slice(0, 10),
        effectivePurchasingPowerMultiplier: purchasingPowerMultiplier,
        equivalentMonthlyTokens,
        estimatedRoutineTasksPerMonth: estimatedRoutineTasks,
        estimatedFrontierTasksPerMonth: estimatedFrontierTasks
      };
    });

    return {
      monthlyBudgetUsd,
      horizons: projections
    };
  }

  /**
   * Generates a comprehensive deflation planning report for the suite.
   */
  generateReport(
    models: ModelPriceSnapshot[],
    monthlyBudgetUsd: number = 20.0
  ): DeflationPlanReport {
    const modelTrajectories = models.map((m) => this.projectModelTrajectory(m));
    const budgetProjection = this.projectBudgetPurchasingPower(monthlyBudgetUsd);

    const insight =
      `At an annualized token cost deflation rate of ${Math.round(this.annualDeflationRate * 100)}%, ` +
      `Orchize projects a $${monthlyBudgetUsd.toFixed(2)} monthly budget will command ` +
      `${budgetProjection.horizons.find((h) => h.horizonMonths === 12)?.effectivePurchasingPowerMultiplier ?? 3.33}x ` +
      `more compute volume in 12 months. Pareto routing thresholds are calibrated forward so high-power models ` +
      `automatically phase into the default routing pool as their cost-to-power ratio drops below commodity parity.`;

    return {
      annualDeflationRate: this.annualDeflationRate,
      baseDate: this.baseDate.toISOString().slice(0, 10),
      models: modelTrajectories,
      budgetProjection,
      routingAdjustmentInsight: insight
    };
  }
}
