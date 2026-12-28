import winston from 'winston';

const onlyWarn = winston.format((info) => {
  return info.level === 'warn' ? info : false;
});

const logFormat = winston.format.printf(({ timestamp, level, message, ...meta }) => {
  return `[${timestamp}] ${level}: ${message} ${JSON.stringify(meta)}`;
});

export const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    logFormat
  ),
  transports: [
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.timestamp(),
        logFormat
      )
    }),
    new winston.transports.File({ filename: 'logs/requests.log' }),
    new winston.transports.File({
      filename: 'logs/blocked.log',
      level: 'warn',
      format: winston.format.combine(
        onlyWarn(),
        winston.format.timestamp(),
        logFormat
      )
    })
  ]
});