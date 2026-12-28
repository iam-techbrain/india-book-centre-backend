const { DataTypes } = require('sequelize');
const sequelize = require('../database');

// Key-value application settings stored in SQLite (e.g. app_name, app_short_name)
const AppSetting = sequelize.define('AppSetting', {
  id: {
    type: DataTypes.STRING,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true
  },
  key: {
    type: DataTypes.STRING,
    allowNull: false,
    unique: true
  },
  value: {
    type: DataTypes.TEXT,
    allowNull: true
  }
}, {
  tableName: 'app_settings',
  timestamps: true
});

module.exports = AppSetting;
