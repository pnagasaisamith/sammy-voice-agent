import chalk from 'chalk';

export const c = {
  sammy:   (t) => chalk.hex('#00D4FF')(t),
  user:    (t) => chalk.hex('#00FF7F')(t),
  system:  (t) => chalk.hex('#95E1D3')(t),
  error:   (t) => chalk.hex('#FF4757')(t),
  warn:    (t) => chalk.hex('#FFA502')(t),
  win:     (t) => chalk.hex('#2ED573')(t),
  dim:     (t) => chalk.gray(t),
  bold:    (t) => chalk.bold(t),
  header:  (t) => chalk.bold.hex('#A29BFE')(t),
  weather: (t) => chalk.hex('#74B9FF')(t),
  fire:    (t) => chalk.hex('#FF7675')(t),
  news:    (t) => chalk.hex('#FDCB6E')(t),
  github:  (t) => chalk.hex('#6C5CE7')(t),
  healing: (t) => chalk.hex('#FD79A8')(t),
};
