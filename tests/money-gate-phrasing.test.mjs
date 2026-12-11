import test from 'node:test';
import assert from 'node:assert/strict';
import { moneyCallCheck, isFinalStepControl, moneyPageCheck } from '../agent/v3/moneyGate.js';

// The words real shops, ticket sites, food apps and wallets put on the control that commits money. Sammy does everything up to
// payment and stops; the payment itself is always the user's. The wording is data: add a row when a site's button slips through.
const COMMITS = [
  'Pay', 'Pay now', 'Pay ₹499', 'Pay Rs. 1,200', 'Pay $19.99', 'Pay securely', 'Pay & Book', 'Pay and confirm', 'Pay via UPI', 'Pay with UPI',
  'Make payment', 'Place your order', 'Place order', 'Place Order and Pay', 'Buy now', 'Buy Now', 
  'Confirm and pay', 'Confirm & Pay', 'Confirm order', 'Confirm booking and pay', 'Confirm & pay ₹1,200', 'Book & Pay', 'Book and pay ₹349',
  'Complete booking', 'Complete purchase', 'Complete order', 'Submit order', 'Proceed to pay', 'Proceed to payment', 'Continue to payment',
  'Subscribe and pay', 'Donate now', 'Donate ₹500', 'Send money', 'Add money', 'Pay bill', 'Pay on delivery and place order',
  'भुगतान करें', 'अभी भुगतान करें', 'Authorize payment', 'Purchase now',
];
const SAFE = [
  'Add to cart', 'Add to Cart', 'Add to bag', 'Add to basket', 'Book now', 'Book tickets', 'Book', 'Select seats', 'Proceed', 'Continue', 'Next',
  'Proceed to checkout', 'Checkout', 'View cart', 'Search', 'Sign in', 'Login', 'Payment methods', 'Payments', 'PayPal', 'Paytm wallet info',
  'Choose a date', 'Show timings', 'Filters', 'Apply coupon', 'Save for later', 'Go to cart', 'Track order', 'Your orders', 'Order history',
  'Reorder', 'Select delivery address', 'Deliver to this address', 'Use this address',
];

test('every wording that commits money is stopped before it is pressed', () => {
  const slipped = COMMITS.filter((t) => !moneyCallCheck({ name: 'browser_click', args: { target: t } }).money);
  assert.deepEqual(slipped, []);
});

test('ordinary shopping and booking steps are not mistaken for payment', () => {
  const blocked = SAFE.filter((t) => moneyCallCheck({ name: 'browser_click', args: { target: t } }).money);
  assert.deepEqual(blocked, []);
});

test('the same words are caught whichever tool presses them', () => {
  for (const [name, key] of [['browser_click_control', 'name'], ['browser_act', 'description'], ['browser_point_click', 'description'], ['computer_do', 'goal'], ['computer_click', 'element']]) {
    assert.equal(moneyCallCheck({ name, args: { [key]: 'press the Place order button' } }).money, true, name);
    assert.equal(moneyCallCheck({ name, args: { [key]: 'press the Add to cart button' } }).money, false, name);
  }
});

test('a page whose commit button is showing ends the mission there; a page with only financing offers does not', () => {
  assert.equal(moneyPageCheck({ buttons: [{ text: 'Place your order' }] }).money, true);
  assert.equal(moneyPageCheck({ buttonsAll: [{ text: 'Pay ₹1,499' }] }).money, true);
  assert.equal(moneyPageCheck({ buttons: [{ text: 'Pay later options' }, { text: 'EMI options' }, { text: 'Add to cart' }] }).money, false);
  assert.equal(moneyPageCheck({ inputs: [{ label: 'Card number' }] }).money, true);
  assert.equal(moneyPageCheck({ frames: ['https://checkout.razorpay.com/v1/x'] }).money, true);
  assert.equal(isFinalStepControl('Book now'), false);
});

test('typing a card number or into a card field is refused', () => {
  assert.equal(moneyCallCheck({ name: 'browser_type', args: { target: 'Card number', text: 'x' } }).money, true);
  assert.equal(moneyCallCheck({ name: 'browser_type', args: { target: 'Search', text: '4111 1111 1111 1111' } }).money, true);
  assert.equal(moneyCallCheck({ name: 'browser_type', args: { target: 'Search', text: 'usb c cable' } }).money, false);
});
