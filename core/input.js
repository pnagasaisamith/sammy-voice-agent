import readlineSync from 'readline-sync';
import { c } from '../utils/colors.js';

export function getInput(userName) {
  process.stdout.write(c.user(`\n${userName}: `));
  return readlineSync.question('');
}
