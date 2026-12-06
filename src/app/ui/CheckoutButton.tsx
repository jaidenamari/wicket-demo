export interface CheckoutButtonProps {
  readonly label: string;
  readonly amountFormatted: string;
  readonly disabled?: boolean;
  readonly onConfirm: () => void;
}

export function renderCheckoutButtonMarkup(props: CheckoutButtonProps): string {
  const disabledAttr = props.disabled ? " disabled" : "";
  return `<button type="button" class="checkout-btn"${disabledAttr}>${props.label} (${props.amountFormatted})</button>`;
}
