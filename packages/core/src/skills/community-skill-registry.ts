export type SkillCategory =
  | "ui_visualization"
  | "code_refactoring"
  | "finance_analytics"
  | "document_design"
  | "devops_automation";

export type SkillPromotionStatus =
  | "experimental"
  | "evaluated"
  | "promoted"
  | "retired";

export interface CommunitySkill {
  id: string;
  name: string;
  version: string;
  category: SkillCategory;
  description: string;
  promptInstructions: string;
  measuredCapabilityDelta: number; // e.g. +0.35 (+35% score improvement)
  measuredCostDeltaUsd: number; // e.g. +0.0015 USD
  promptTokenOverhead: number;
  status: SkillPromotionStatus;
  isEnabled: boolean;
  author: string;
  tags: string[];
}

/**
 * Built-in 3D Interactive Buttons community skill:
 * Gives models precise skeuomorphic, shaded, interactive 3D button styling capabilities
 * for HTML/CSS generative artifacts while measuring token overhead and capability uplift.
 */
export const SKILL_3D_BUTTONS_UI: CommunitySkill = {
  id: "3d-buttons-ui",
  name: "Interactive 3D Skeuomorphic Buttons",
  version: "1.2.0",
  category: "ui_visualization",
  description:
    "Renders tactile, shaded, interactive 3D buttons with specular highlights, depth extrusion, realistic pressed animations, and dynamic click feedback.",
  promptInstructions: `When generating user interfaces or buttons, use rich 3D styling:
- Depth: box-shadow: 0 6px 0 var(--btn-shadow), 0 8px 12px rgba(0,0,0,0.25);
- Hover: transform: translateY(-2px); box-shadow: 0 8px 0 var(--btn-shadow), 0 12px 18px rgba(0,0,0,0.3);
- Active / Pressed: transform: translateY(4px); box-shadow: 0 2px 0 var(--btn-shadow), 0 4px 6px rgba(0,0,0,0.2);
- Lighting: Linear gradients with 1px top highlight (inset 0 1px 0 rgba(255,255,255,0.4));
- Tactile feedback: smooth cubic-bezier transitions for tactile realism.`,
  measuredCapabilityDelta: 0.38, // +38% user rating on visual UI tasks
  measuredCostDeltaUsd: 0.0008, // Negligible cost increase
  promptTokenOverhead: 140,
  status: "promoted",
  isEnabled: true,
  author: "community.orchize.ui",
  tags: ["3d", "buttons", "skeuomorphic", "generative_ui", "css3d"]
};

export class CommunitySkillRegistry {
  private static instance: CommunitySkillRegistry;
  private readonly skills = new Map<string, CommunitySkill>();

  constructor() {
    this.registerSkill(SKILL_3D_BUTTONS_UI);
  }

  static getInstance(): CommunitySkillRegistry {
    if (!CommunitySkillRegistry.instance) {
      CommunitySkillRegistry.instance = new CommunitySkillRegistry();
    }
    return CommunitySkillRegistry.instance;
  }

  registerSkill(skill: CommunitySkill): void {
    this.skills.set(skill.id, { ...skill });
  }

  getSkill(skillId: string): CommunitySkill | undefined {
    const skill = this.skills.get(skillId);
    return skill ? { ...skill } : undefined;
  }

  enableSkill(skillId: string): boolean {
    const skill = this.skills.get(skillId);
    if (!skill || skill.status === "retired") return false;
    skill.isEnabled = true;
    return true;
  }

  disableSkill(skillId: string): boolean {
    const skill = this.skills.get(skillId);
    if (!skill) return false;
    skill.isEnabled = false;
    return true;
  }

  listSkills(category?: SkillCategory): CommunitySkill[] {
    const list = Array.from(this.skills.values());
    if (category) {
      return list.filter((s) => s.category === category);
    }
    return list;
  }

  listEnabledSkills(): CommunitySkill[] {
    return Array.from(this.skills.values()).filter((s) => s.isEnabled && s.status !== "retired");
  }

  /**
   * Selects only enabled, non-retired skills that match the prompt and domain,
   * avoiding token overhead on unrelated backend, CLI, or analytical requests.
   */
  matchingSkillsForPrompt(prompt: string, domain?: string): CommunitySkill[] {
    const text = prompt.trim();
    if (!text) return [];
    const lower = text.toLowerCase();
    const isSvgOnly = /\bstandalone\s+svg\b|\bimage\/svg\+xml\b/i.test(text);
    return this.listEnabledSkills().filter((skill) => {
      if (skill.category === "ui_visualization") {
        if (isSvgOnly) return false;
        return /\b(?:html|css|button|buttons|skeuomorphic|3d\s+ui|3d\s+button|web\s+ui|interactive\s+ui|landing\s+page|frontend\s+ui|widget)\b/i.test(text);
      }
      if (skill.category === "finance_analytics") {
        return domain === "finance" || /\b(?:ebitda|margin|balance\s+sheet|cash\s+flow|variance|reconcil)\b/i.test(text);
      }
      if (skill.category === "code_refactoring") {
        return /\b(?:refactor|modularize|decouple|clean\s+up)\b/i.test(text);
      }
      if (skill.category === "document_design") {
        return domain === "business" || /\b(?:memo|report|proposal|executive\s+summary)\b/i.test(text);
      }
      if (skill.category === "devops_automation") {
        return /\b(?:docker|dockerfile|ci\/cd|pipeline|kubernetes|deploy)\b/i.test(text);
      }
      return skill.tags.some((tag) => lower.includes(tag.toLowerCase()));
    });
  }

  exportToggleState(): Record<string, boolean> {
    const out: Record<string, boolean> = {};
    for (const [id, skill] of this.skills.entries()) {
      out[id] = skill.isEnabled;
    }
    return out;
  }

  importToggleState(state: Record<string, unknown>): void {
    for (const [id, enabled] of Object.entries(state)) {
      if (typeof enabled !== "boolean") continue;
      const skill = this.skills.get(id);
      if (!skill) continue;
      if (enabled && skill.status !== "retired") skill.isEnabled = true;
      else if (!enabled) skill.isEnabled = false;
    }
  }

  /**
   * Promotes or retires a community skill based on empirical capability-per-dollar evaluations.
   */
  evaluateSkill(
    skillId: string,
    evaluation: {
      testedCases: number;
      capabilityDelta: number;
      costDeltaUsd: number;
    }
  ): CommunitySkill | undefined {
    const skill = this.skills.get(skillId);
    if (!skill) return undefined;

    skill.measuredCapabilityDelta = evaluation.capabilityDelta;
    skill.measuredCostDeltaUsd = evaluation.costDeltaUsd;

    // Capability per dollar uplift check
    // If capability improves while cost increase is reasonable, promote; otherwise retire
    if (evaluation.capabilityDelta > 0.15 && evaluation.costDeltaUsd <= 0.05) {
      skill.status = "promoted";
      skill.isEnabled = true;
    } else if (evaluation.capabilityDelta < 0.0) {
      skill.status = "retired";
      skill.isEnabled = false;
    } else {
      skill.status = "evaluated";
    }

    return { ...skill };
  }

  clear(): void {
    this.skills.clear();
    this.registerSkill(SKILL_3D_BUTTONS_UI);
  }
}
