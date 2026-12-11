// The tutorial and daily reward are independent async flows. Do not mount one
// over the other's controls. Both surfaces are direct children of document.body.
export async function afterOnboardingDialog(
  other: 'tutorial-overlay' | 'daily-login-modal',
  show: () => void,
): Promise<void> {
  while (document.getElementById(other)) {
    await new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        if (document.getElementById(other)) return;
        observer.disconnect();
        resolve();
      });
      observer.observe(document.body, { childList: true });
    });
  }
  // No await between the last check and rendering: another producer cannot
  // take the surface between these steps.
  show();
}
