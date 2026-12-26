const express = require('express');
const router = express.Router();
const { Op } = require('sequelize');
const {
  School,
  User,
  Student,
  StudentItem,
  BookBundle,
  BookBundleItem,
  Item,
  SchoolAccountTransaction
} = require('../models');
const { sendSuccess, sendError } = require('../utils/response');
const { extractActorName } = require('../utils/inventoryStock');
const { resolveItemStatus } = require('../utils/studentItemsHelper');

// Complete School-Wise Account & Books Report (Deposited, Collected, Expenses, Available Books, Books To Bring)
router.get('/summary', async (req, res) => {
  try {
    const { school_id, start_date, end_date } = req.query;
    const filterSid = school_id && school_id !== 'ALL' ? parseInt(school_id) : null;

    const schoolWhere = filterSid && !isNaN(filterSid) ? { id: filterSid } : {};
    const txnWhere = {};
    const studentWhere = {};
    if (filterSid && !isNaN(filterSid)) {
      txnWhere.school_id = filterSid;
      studentWhere.school_id = filterSid;
    }
    if (start_date && end_date) {
      txnWhere.entry_date = { [Op.between]: [start_date, end_date] };
      studentWhere.entry_date = { [Op.between]: [start_date, end_date] };
    } else if (start_date) {
      txnWhere.entry_date = { [Op.gte]: start_date };
      studentWhere.entry_date = { [Op.gte]: start_date };
    } else if (end_date) {
      txnWhere.entry_date = { [Op.lte]: end_date };
      studentWhere.entry_date = { [Op.lte]: end_date };
    }

    const [schools, txns, students, studentItems, bundles, bundleItems, warehouseItems] = await Promise.all([
      School.findAll({ where: schoolWhere, order: [['id', 'ASC']], raw: true }),
      SchoolAccountTransaction.findAll({ where: txnWhere, order: [['entry_date', 'DESC'], ['id', 'DESC']], raw: true }),
      Student.findAll({
        where: studentWhere,
        attributes: ['id', 'school_id', 'net_payable', 'paid_amount', 'due_amount'],
        raw: true
      }),
      StudentItem.findAll({
        where: filterSid && !isNaN(filterSid) ? { school_id: filterSid } : {},
        attributes: ['school_id', 'item_code', 'item_name', 'item_type', 'qty', 'status'],
        raw: true
      }),
      BookBundle.findAll({
        where: filterSid && !isNaN(filterSid) ? { school_id: filterSid } : {},
        attributes: ['id', 'school_id'],
        raw: true
      }),
      BookBundleItem.findAll({ raw: true }),
      Item.findAll({
        attributes: ['id', 'item_code', 'name', 'item_type', 'school_id', 'stock_qty'],
        raw: true
      })
    ]);

    const bundleSchoolMap = new Map();
    bundles.forEach((b) => bundleSchoolMap.set(b.id, Number(b.school_id)));

    const perSchool = new Map();
    for (const sch of schools) {
      perSchool.set(sch.id, {
        school_id: sch.id,
        school_code: sch.code,
        school_name: sch.name,
        bundle_employee_id: sch.bundle_employee_id || null,
        bundle_employee_name: sch.bundle_employee_name || 'Unassigned',
        total_deposited: 0,
        total_expenses: 0,
        fund_balance: 0,
        student_sales_collected: 0,
        student_sales_due: 0,
        net_account_balance: 0,
        expense_by_category: {},
        total_books_available: 0,
        total_books_sold: 0,
        total_books_needed: 0,
        books_map: new Map()
      });
    }

    const ensureBook = (schObj, code, name, itemType) => {
      const upper = (code || '').toUpperCase();
      if (!schObj.books_map.has(upper)) {
        schObj.books_map.set(upper, {
          item_code: upper,
          item_name: name || upper,
          item_type: itemType || 'BOOK',
          available_qty: 0,
          sold_qty: 0,
          pending_qty: 0,
          due_qty: 0,
          to_bring_qty: 0
        });
      }
      return schObj.books_map.get(upper);
    };

    for (const t of txns) {
      const schObj = perSchool.get(Number(t.school_id));
      if (!schObj) continue;
      const amt = parseFloat(t.amount) || 0;
      if ((t.txn_type || '').toUpperCase() === 'EXPENSE') {
        schObj.total_expenses += amt;
        const cat = (t.category || 'OTHER').toUpperCase();
        schObj.expense_by_category[cat] = Math.round(((schObj.expense_by_category[cat] || 0) + amt) * 100) / 100;
      } else {
        schObj.total_deposited += amt;
      }
    }

    for (const st of students) {
      const schObj = perSchool.get(Number(st.school_id));
      if (!schObj) continue;
      schObj.student_sales_collected += parseFloat(st.paid_amount) || 0;
      schObj.student_sales_due += parseFloat(st.due_amount) || 0;
    }

    for (const bi of bundleItems) {
      const sid = bundleSchoolMap.get(bi.bundle_id);
      if (!sid) continue;
      const schObj = perSchool.get(sid);
      if (!schObj) continue;
      const bk = ensureBook(schObj, bi.item_code, bi.item_name, bi.item_type);
      bk.available_qty += parseInt(bi.remaining_qty) || 0;
      bk.due_qty += parseInt(bi.due_qty) || 0;
    }

    for (const it of warehouseItems) {
      if (!it.school_id) continue;
      const schObj = perSchool.get(Number(it.school_id));
      if (!schObj) continue;
      const bk = ensureBook(schObj, it.item_code, it.name, it.item_type);
      bk.available_qty += parseInt(it.stock_qty) || 0;
    }

    for (const si of studentItems) {
      const schObj = perSchool.get(Number(si.school_id));
      if (!schObj) continue;
      const bk = ensureBook(schObj, si.item_code, si.item_name, si.item_type);
      const st = resolveItemStatus(si);
      const q = Math.max(1, parseInt(si.qty) || 1);
      if (st === 'ISSUED') {
        bk.sold_qty += q;
      } else if (st === 'PENDING') {
        bk.pending_qty += q;
      }
    }

    const overall = {
      total_schools: schools.length,
      total_deposited: 0,
      total_expenses: 0,
      fund_balance: 0,
      student_sales_collected: 0,
      student_sales_due: 0,
      net_account_balance: 0,
      total_books_available: 0,
      total_books_sold: 0,
      total_books_needed: 0,
      expense_by_category: {}
    };

    const schoolSummaries = Array.from(perSchool.values()).map((sch) => {
      sch.total_deposited = Math.round(sch.total_deposited * 100) / 100;
      sch.total_expenses = Math.round(sch.total_expenses * 100) / 100;
      sch.student_sales_collected = Math.round(sch.student_sales_collected * 100) / 100;
      sch.student_sales_due = Math.round(sch.student_sales_due * 100) / 100;
      sch.fund_balance = Math.round((sch.total_deposited - sch.total_expenses) * 100) / 100;
      sch.net_account_balance = Math.round((sch.total_deposited + sch.student_sales_collected - sch.total_expenses) * 100) / 100;

      const booksList = Array.from(sch.books_map.values()).map((bk) => {
        const needed = Math.max(0, (bk.pending_qty + bk.due_qty) - bk.available_qty) + bk.due_qty;
        bk.to_bring_qty = Math.max(bk.due_qty, Math.max(0, bk.pending_qty - bk.available_qty) + bk.due_qty);
        sch.total_books_available += bk.available_qty;
        sch.total_books_sold += bk.sold_qty;
        sch.total_books_needed += bk.to_bring_qty;
        return bk;
      }).sort((a, b) => b.to_bring_qty - a.to_bring_qty || a.item_name.localeCompare(b.item_name));

      overall.total_deposited += sch.total_deposited;
      overall.total_expenses += sch.total_expenses;
      overall.student_sales_collected += sch.student_sales_collected;
      overall.student_sales_due += sch.student_sales_due;
      overall.total_books_available += sch.total_books_available;
      overall.total_books_sold += sch.total_books_sold;
      overall.total_books_needed += sch.total_books_needed;

      for (const [cat, val] of Object.entries(sch.expense_by_category)) {
        overall.expense_by_category[cat] = Math.round(((overall.expense_by_category[cat] || 0) + val) * 100) / 100;
      }

      const { books_map, ...rest } = sch;
      return {
        ...rest,
        books: booksList
      };
    });

    overall.total_deposited = Math.round(overall.total_deposited * 100) / 100;
    overall.total_expenses = Math.round(overall.total_expenses * 100) / 100;
    overall.student_sales_collected = Math.round(overall.student_sales_collected * 100) / 100;
    overall.student_sales_due = Math.round(overall.student_sales_due * 100) / 100;
    overall.fund_balance = Math.round((overall.total_deposited - overall.total_expenses) * 100) / 100;
    overall.net_account_balance = Math.round((overall.total_deposited + overall.student_sales_collected - overall.total_expenses) * 100) / 100;

    return sendSuccess(res, { summary: overall, schools: schoolSummaries }, 'School account summary fetched successfully', 200);
  } catch (error) {
    console.error('[SchoolAccount Summary Error]:', error);
    return sendError(res, 'Failed to fetch school account summary', 500, error.message);
  }
});

// List school account ledger transactions
router.get('/transactions', async (req, res) => {
  try {
    const { school_id, txn_type, category, start_date, end_date, search } = req.query;
    const andConditions = [];

    if (school_id && school_id !== 'ALL') {
      const sid = parseInt(school_id);
      if (!isNaN(sid)) andConditions.push({ school_id: sid });
    }
    if (txn_type && txn_type !== 'ALL') {
      andConditions.push({ txn_type: txn_type.trim().toUpperCase() });
    }
    if (category && category !== 'ALL') {
      andConditions.push({ category: category.trim().toUpperCase() });
    }
    if (start_date && end_date) {
      andConditions.push({ entry_date: { [Op.between]: [start_date, end_date] } });
    } else if (start_date) {
      andConditions.push({ entry_date: { [Op.gte]: start_date } });
    } else if (end_date) {
      andConditions.push({ entry_date: { [Op.lte]: end_date } });
    }
    if (search && search.trim() !== '') {
      const q = `%${search.trim()}%`;
      andConditions.push({
        [Op.or]: [
          { description: { [Op.like]: q } },
          { category: { [Op.like]: q } },
          { employee_name: { [Op.like]: q } },
          { transaction_no: { [Op.like]: q } },
          { school_name: { [Op.like]: q } }
        ]
      });
    }

    const whereClause = andConditions.length > 0 ? { [Op.and]: andConditions } : {};
    const transactions = await SchoolAccountTransaction.findAll({
      where: whereClause,
      order: [['entry_date', 'DESC'], ['id', 'DESC']]
    });

    let totalDeposited = 0;
    let totalExpenses = 0;
    transactions.forEach((t) => {
      const amt = parseFloat(t.amount) || 0;
      if ((t.txn_type || '').toUpperCase() === 'EXPENSE') totalExpenses += amt;
      else totalDeposited += amt;
    });

    return sendSuccess(res, {
      summary: {
        count: transactions.length,
        total_deposited: Math.round(totalDeposited * 100) / 100,
        total_expenses: Math.round(totalExpenses * 100) / 100,
        fund_balance: Math.round((totalDeposited - totalExpenses) * 100) / 100
      },
      transactions
    }, 'School account transactions fetched successfully', 200);
  } catch (error) {
    return sendError(res, 'Failed to fetch school account transactions', 500, error.message);
  }
});

// Add a DEPOSIT (paisa dala) or EXPENSE (kharch kiya) entry to a school account
router.post('/transactions', async (req, res) => {
  try {
    const {
      school_id,
      employee_id,
      employee_name,
      entry_date,
      txn_type,
      category,
      amount,
      payment_mode,
      transaction_no,
      description
    } = req.body;

    const sid = parseInt(school_id);
    if (isNaN(sid)) {
      return sendError(res, 'Valid school_id is required', 400);
    }

    const school = await School.findByPk(sid);
    if (!school) {
      return sendError(res, 'School not found', 404);
    }

    const parsedAmt = parseFloat(amount);
    if (isNaN(parsedAmt) || parsedAmt <= 0) {
      return sendError(res, 'Amount must be greater than 0', 400);
    }

    const type = (txn_type || 'DEPOSIT').toString().trim().toUpperCase() === 'EXPENSE' ? 'EXPENSE' : 'DEPOSIT';

    let empId = employee_id ? parseInt(employee_id) : (school.bundle_employee_id || null);
    let empName = employee_name ? employee_name.trim() : (school.bundle_employee_name || null);
    if (empId && !isNaN(empId)) {
      const u = await User.findByPk(empId);
      if (u) empName = u.name;
    } else {
      empId = null;
    }

    const txn = await SchoolAccountTransaction.create({
      school_id: school.id,
      school_name: school.name,
      employee_id: empId,
      employee_name: empName,
      entry_date: entry_date || new Date().toISOString().split('T')[0],
      txn_type: type,
      category: category ? category.trim().toUpperCase() : (type === 'DEPOSIT' ? 'FUND_DEPOSIT' : 'OTHER'),
      amount: Math.round(parsedAmt * 100) / 100,
      payment_mode: payment_mode ? payment_mode.trim().toUpperCase() : 'CASH',
      transaction_no: transaction_no ? transaction_no.trim() : null,
      description: description ? description.trim() : null,
      performed_by: extractActorName(req)
    });

    return sendSuccess(
      res,
      txn,
      type === 'DEPOSIT'
        ? `₹${txn.amount} deposited to ${school.name} account`
        : `₹${txn.amount} expense recorded for ${school.name}`,
      201
    );
  } catch (error) {
    return sendError(res, 'Failed to record school account transaction', 500, error.message);
  }
});

// Delete a school account transaction
router.delete('/transactions/:id', async (req, res) => {
  try {
    const txn = await SchoolAccountTransaction.findByPk(req.params.id);
    if (!txn) {
      return sendError(res, 'Transaction not found', 404);
    }
    await txn.destroy();
    return sendSuccess(res, null, 'Transaction deleted successfully', 200);
  } catch (error) {
    return sendError(res, 'Failed to delete transaction', 500, error.message);
  }
});

module.exports = router;
