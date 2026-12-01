/**
 * Provider-agnostic interfaces for optional local CLI/subscription execution
 * bridges. Concrete subscription-CLI adapters are loaded as optional plugins
 * outside the open-source core.
 */
export interface SubscriptionAuthenticationState {
  installed: boolean;
  authenticated: boolean;
  authenticationMode?: "chatgpt" | "api_key" | "unknown";
  loginInProgress: boolean;
  message: string;
  checkedAt: string;
}

export interface SubscriptionLoginStartResult {
  started: boolean;
  alreadyAuthenticated: boolean;
  message: string;
}

export interface SubscriptionExecutionBridge {
  authenticationStatus(): SubscriptionAuthenticationState;
  refreshAuthentication(options?: {
    maxAgeMs?: number;
  }): Promise<SubscriptionAuthenticationState>;
  beginLogin?(): Promise<SubscriptionLoginStartResult>;
}

export type CodexAuthenticationState = SubscriptionAuthenticationState;
export type CodexLoginStartResult = SubscriptionLoginStartResult;

export interface CodexExecutionBridge extends SubscriptionExecutionBridge {
  beginLogin(): Promise<CodexLoginStartResult>;
}

export type AntigravityAuthenticationState = Omit<
  SubscriptionAuthenticationState,
  "authenticationMode"
>;

export interface AntigravityExecutionBridge {
  authenticationStatus(): AntigravityAuthenticationState;
  refreshAuthentication(options?: {
    maxAgeMs?: number;
  }): Promise<AntigravityAuthenticationState>;
}
