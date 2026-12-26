const { DataTypes } = require('sequelize');
const sequelize = require('../database');

// School-wise financial ledger tracking deposits (kitna paisa dala) and expenses (kitna/kaha kharch hua)
const SchoolAccountTransaction = sequelize.define('SchoolAccountTransaction', {
  id: {
    type: DataTypes.INTEGER,
    autoIncrement: true,
    primaryKey: true
  },
  school_id: {
    type: DataTypes.INTEGER,
    allowNull: false
  },
  school_name: {
    type: DataTypes.STRING,
    allowNull: false
  },
  employee_id: {
    type: DataTypes.INTEGER,
    allowNull: true
  },
  employee_name: {
    type: DataTypes.STRING,
    allowNull: true
  },
  entry_date: {
    type: DataTypes.DATEONLY,
    allowNull: false,
    defaultValue: DataTypes.NOW
  },
  txn_type: {
    type: DataTypes.STRING,
    allowNull: false,
    defaultValue: 'DEPOSIT' // DEPOSIT | EXPENSE
  },
  category: {
    type: DataTypes.STRING,
    allowNull: true,
    defaultValue: 'FUND_DEPOSIT'
  },
  amount: {
    type: DataTypes.FLOAT,
    allowNull: false,
    defaultValue: 0
  },
  payment_mode: {
    type: DataTypes.STRING,
    allowNull: true,
    defaultValue: 'CASH'
  },
  transaction_no: {
    type: DataTypes.STRING,
    allowNull: true
  },
  description: {
    type: DataTypes.TEXT,
    allowNull: true
  },
  performed_by: {
    type: DataTypes.STRING,
    allowNull: true
  }
}, {
  tableName: 'school_account_transactions',
  timestamps: true
});

module.exports = SchoolAccountTransaction;
