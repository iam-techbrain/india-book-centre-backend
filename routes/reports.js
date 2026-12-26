const express = require('express');
const router = express.Router();
const { Op } = require('sequelize');
const { Item, School, Student, StudentItem, ItemStockLog, BookBundle, BookBundleItem } = require('../models');
const { sendSuccess, sendError } = require('../utils/response');
const { resolveItemStatus, getStudentItemsMap, normalizeChecklistWithStatus, summarizeChecklistStatuses } = require('../utils/studentItemsHelper');

// School-wise Books Report: Total Books, Remaining Stock (from Bundles), Sold Books, Due Books
router.get('/school-books', async (req, res) => {
  try {
    const { school_id, class_id } = req.query;
    const filterSchoolId = school_id && school_id !== 'ALL' ? school_id : null;
    const filterClassId = class_id ? parseInt(class_id.toString().replace(/[^0-9]/g, '')) || null : null;

    const [schools, allItems, allBundles, allBundleItems, allStudents, allStudentItems] = await Promise.all([
      School.findAll({ order: [['id', 'ASC']] }),
      Item.findAll({ order: [['class_id', 'ASC'], ['item_type', 'ASC'], ['id', 'ASC']] }),
      BookBundle.findAll({ raw: true }),
      BookBundleItem.findAll({ raw: true }),
      Student.findAll({
        attributes: ['id', 'school_id', 'class_id', 'net_payable', 'paid_amount', 'due_amount', 'payment_status'],
        order: [['school_id', 'ASC'], ['id', 'ASC']],
        raw: true
      }),
      StudentItem.findAll({
        attributes: ['student_pk', 'school_id', 'class_id', 'item_code', 'qty', 'price', 'status', 'subtotal'],
        raw: true
      })
    ]);

    const filteredItems = filterClassId
      ? allItems.filter((it) => Number(it.class_id) === filterClassId)
      : allItems;

    const bundleMetaById = new Map();
    for (const b of allBundles) {
      bundleMetaById.set(b.id, b);
    }

    // Aggregate packed bundle inventory per (school_id, item_code) from book_bundle_items
    const bundleStockBySchool = new Map();
    for (const bi of allBundleItems) {
      const parent = bundleMetaById.get(bi.bundle_id);
      if (!parent) continue;
      if (filterClassId && Number(parent.class_id) !== filterClassId) continue;

      const sid = Number(parent.school_id);
      if (!bundleStockBySchool.has(sid)) bundleStockBySchool.set(sid, new Map());
      const itemMap = bundleStockBySchool.get(sid);
      const code = (bi.item_code || '').toString().trim().toUpperCase();
      if (!code) continue;

      const cur = itemMap.get(code) || {
        item_id: bi.item_id,
        item_code: code,
        item_name: bi.item_name,
        item_type: bi.item_type,
        class_id: parent.class_id,
        class_grade: parent.class_grade,
        price: parseFloat(bi.price) || 0,
        prepared_qty: 0,
        remaining_qty: 0,
        issued_qty: 0
      };
      cur.prepared_qty += parseInt(bi.prepared_qty) || 0;
      cur.remaining_qty += parseInt(bi.remaining_qty) || 0;
      cur.issued_qty += parseInt(bi.issued_qty) || 0;
      itemMap.set(code, cur);
    }

    // Aggregate per-(schoolId, itemCode) and per-school student metrics directly from StudentItem + Student SQL rows
    const usageBySchoolItem = {};
    const schoolFinancials = {};
    const studentPaymentDueMap = new Map();

    const ensureSchoolFin = (sid) => {
      if (!schoolFinancials[sid]) {
        schoolFinancials[sid] = {
          total_students: 0,
          net_payable: 0,
          paid_amount: 0,
          due_amount: 0
        };
      }
      return schoolFinancials[sid];
    };

    const ensureUsage = (sid, code) => {
      const key = `${sid}::${code}`;
      if (!usageBySchoolItem[key]) {
        usageBySchoolItem[key] = {
          sold_qty: 0,
          sale_amount: 0,
          pending_qty: 0,
          declined_qty: 0,
          payment_due_qty: 0
        };
      }
      return usageBySchoolItem[key];
    };

    for (const student of allStudents) {
      if (filterClassId && Number(student.class_id) !== filterClassId) continue;

      const sid = Number(student.school_id);
      const fin = ensureSchoolFin(sid);
      fin.total_students += 1;
      fin.net_payable += parseFloat(student.net_payable) || 0;
      fin.paid_amount += parseFloat(student.paid_amount) || 0;
      fin.due_amount += parseFloat(student.due_amount) || 0;

      const hasPaymentDue = (parseFloat(student.due_amount) || 0) > 0 || student.payment_status !== 'PAID';
      studentPaymentDueMap.set(student.id, hasPaymentDue);
    }

    for (const entry of allStudentItems) {
      if (filterClassId && Number(entry.class_id) !== filterClassId) continue;
      const code = (entry.item_code || '').toString().trim().toUpperCase();
      if (!code) continue;

      const sid = Number(entry.school_id);
      const qty = Math.max(1, parseInt(entry.qty) || 1);
      const itemStatus = resolveItemStatus(entry);
      const price = parseFloat(entry.price) || 0;
      const subtotal = parseFloat(entry.subtotal) || (itemStatus === 'ISSUED' ? price * qty : 0);
      const hasPaymentDue = studentPaymentDueMap.get(entry.student_pk) || false;

      const su = ensureUsage(sid, code);

      if (itemStatus === 'ISSUED') {
        su.sold_qty += qty;
        su.sale_amount += subtotal;
        if (hasPaymentDue) {
          su.payment_due_qty += qty;
        }
      } else if (itemStatus === 'DECLINED') {
        su.declined_qty += qty;
      } else {
        su.pending_qty += qty;
      }
    }

    const itemByCode = {};
    for (const it of filteredItems) {
      itemByCode[(it.item_code || '').toUpperCase()] = it;
    }

    // Build report rows per registered school
    const schoolReports = [];

    for (const school of schools) {
      if (filterSchoolId && filterSchoolId !== 'GLOBAL' && Number(filterSchoolId) !== school.id) {
        continue;
      }
      if (filterSchoolId === 'GLOBAL') continue;

      const schoolBundleMap = bundleStockBySchool.get(school.id) || new Map();
      const bundleCodes = new Set(schoolBundleMap.keys());

      // Legacy school-linked items (if any) + global catalog items used directly (OTHER) by this school's students
      const legacyAssignedItems = filteredItems.filter(
        (it) => Number(it.school_id) === school.id && !bundleCodes.has((it.item_code || '').toUpperCase())
      );
      const legacyCodes = new Set(legacyAssignedItems.map((it) => (it.item_code || '').toUpperCase()));

      const referencedGlobalCodes = new Set();
      Object.keys(usageBySchoolItem).forEach((key) => {
        const [sidStr, code] = key.split('::');
        if (Number(sidStr) === school.id && !bundleCodes.has(code) && !legacyCodes.has(code)) {
          referencedGlobalCodes.add(code);
        }
      });

      const bookBreakdown = [];
      let totalBooks = 0;
      let dispatchedBooks = 0;
      const returnedBooks = 0;
      let remainingBooks = 0;
      let soldBooks = 0;
      let pendingIssueBooks = 0;
      let declinedBooks = 0;
      let paymentDueBooks = 0;
      let saleAmount = 0;

      // 1. Packed Bundle Inventory from BookBundleItem (Primary School-Wise Bundle Stock)
      for (const bi of schoolBundleMap.values()) {
        const code = bi.item_code;
        const u = usageBySchoolItem[`${school.id}::${code}`] || {
          sold_qty: 0,
          sale_amount: 0,
          pending_qty: 0,
          declined_qty: 0,
          payment_due_qty: 0
        };
        const catalogItem = itemByCode[code];
        const rem = bi.remaining_qty;
        const soldCount = Math.max(bi.issued_qty, u.sold_qty);
        const tot = rem + soldCount;

        dispatchedBooks += bi.prepared_qty;
        remainingBooks += rem;
        soldBooks += soldCount;
        totalBooks += tot;
        pendingIssueBooks += u.pending_qty;
        declinedBooks += (u.declined_qty || 0);
        paymentDueBooks += u.payment_due_qty;
        saleAmount += u.sale_amount > 0 ? u.sale_amount : (soldCount * bi.price);

        bookBreakdown.push({
          id: bi.item_id,
          item_code: bi.item_code,
          name: bi.item_name,
          item_type: bi.item_type,
          class_id: bi.class_id,
          class_grade: bi.class_grade,
          subject: catalogItem?.subject || '-',
          curriculum: school.curriculum || 'NCERT',
          price: bi.price,
          is_global: false,
          dispatched_qty: bi.prepared_qty,
          returned_qty: 0,
          school_sold_qty: bi.issued_qty,
          total_books: tot,
          remaining_books: rem,
          sold_books: soldCount,
          due_books: u.pending_qty,
          pending_issue_books: u.pending_qty,
          declined_books: u.declined_qty || 0,
          payment_due_books: u.payment_due_qty,
          sale_amount: u.sale_amount > 0 ? u.sale_amount : (soldCount * bi.price)
        });
      }

      // 2. Legacy directly assigned items (backward compatibility)
      for (const it of legacyAssignedItems) {
        const code = it.item_code.toUpperCase();
        const u = usageBySchoolItem[`${school.id}::${code}`] || {
          sold_qty: 0,
          sale_amount: 0,
          pending_qty: 0,
          payment_due_qty: 0
        };
        const rem = parseInt(it.stock_qty) || 0;
        const tot = rem + u.sold_qty;

        remainingBooks += rem;
        soldBooks += u.sold_qty;
        totalBooks += tot;
        pendingIssueBooks += u.pending_qty;
        paymentDueBooks += u.payment_due_qty;
        saleAmount += u.sale_amount;

        bookBreakdown.push({
          id: it.id,
          item_code: it.item_code,
          name: it.name,
          item_type: it.item_type,
          class_id: it.class_id,
          class_grade: it.class_grade,
          subject: it.subject || '-',
          curriculum: it.curriculum || 'NCERT',
          price: parseFloat(it.price) || 0,
          is_global: false,
          total_books: tot,
          remaining_books: rem,
          sold_books: u.sold_qty,
          due_books: u.pending_qty,
          pending_issue_books: u.pending_qty,
          payment_due_books: u.payment_due_qty,
          sale_amount: u.sale_amount
        });
      }

      // 3. Direct student sales/pending from Main Warehouse (without separate dispatch)
      for (const code of referencedGlobalCodes) {
        const u = usageBySchoolItem[`${school.id}::${code}`];
        const it = itemByCode[code];
        if (!u || !it) continue;

        soldBooks += u.sold_qty;
        totalBooks += u.sold_qty;
        pendingIssueBooks += u.pending_qty;
        declinedBooks += (u.declined_qty || 0);
        paymentDueBooks += u.payment_due_qty;
        saleAmount += u.sale_amount;

        bookBreakdown.push({
          id: it ? it.id : null,
          item_code: code,
          name: it ? it.name : code,
          item_type: it ? it.item_type : 'BOOK',
          class_id: it ? it.class_id : null,
          class_grade: it ? it.class_grade : '-',
          subject: it ? (it.subject || '-') : '-',
          curriculum: it ? (it.curriculum || 'NCERT') : 'NCERT',
          price: it ? (parseFloat(it.price) || 0) : 0,
          is_global: true,
          total_books: u.sold_qty,
          remaining_books: 0,
          sold_books: u.sold_qty,
          due_books: u.pending_qty,
          pending_issue_books: u.pending_qty,
          declined_books: u.declined_qty || 0,
          payment_due_books: u.payment_due_qty,
          sale_amount: u.sale_amount
        });
      }

      const fin = schoolFinancials[school.id] || {
        total_students: 0,
        net_payable: 0,
        paid_amount: 0,
        due_amount: 0
      };

      schoolReports.push({
        school_id: school.id,
        school_code: school.code,
        school_name: school.name,
        board_type: school.board_type,
        curriculum: school.curriculum,
        status: school.status,
        is_global_bucket: false,
        total_students: fin.total_students,
        total_titles: bookBreakdown.length,
        assigned_titles_count: schoolBundleMap.size + legacyAssignedItems.length,
        dispatched_books: dispatchedBooks,
        returned_books: returnedBooks,
        total_books: totalBooks,
        remaining_books: remainingBooks,
        sold_books: soldBooks,
        due_books: pendingIssueBooks,
        pending_issue_books: pendingIssueBooks,
        declined_books: declinedBooks,
        payment_due_books: paymentDueBooks,
        sale_amount: saleAmount,
        paid_amount: fin.paid_amount,
        due_amount: fin.due_amount,
        books: bookBreakdown
      });
    }

    // Main Warehouse row tracks unsent godown inventory only (student sales are attributed to each school)
    const warehouseItems = filteredItems.filter((it) => !it.school_id);
    if ((!filterSchoolId || filterSchoolId === 'GLOBAL') && warehouseItems.length > 0) {
      let gRem = 0;

      const globalBreakdown = warehouseItems.map((it) => {
        const rem = parseInt(it.stock_qty) || 0;
        gRem += rem;

        return {
          id: it.id,
          item_code: it.item_code,
          name: it.name,
          item_type: it.item_type,
          class_id: it.class_id,
          class_grade: it.class_grade,
          subject: it.subject || '-',
          curriculum: it.curriculum || 'NCERT',
          price: parseFloat(it.price) || 0,
          is_global: true,
          total_books: rem,
          remaining_books: rem,
          sold_books: 0,
          due_books: 0,
          pending_issue_books: 0,
          payment_due_books: 0,
          sale_amount: 0
        };
      });

      schoolReports.push({
        school_id: null,
        school_code: 'WAREHOUSE',
        school_name: 'Main Warehouse (Unsent Godown Stock)',
        board_type: 'ALL',
        curriculum: 'ALL',
        status: 'ACTIVE',
        is_global_bucket: true,
        total_students: 0,
        total_titles: globalBreakdown.length,
        assigned_titles_count: globalBreakdown.length,
        dispatched_books: 0,
        returned_books: 0,
        total_books: gRem,
        remaining_books: gRem,
        sold_books: 0,
        due_books: 0,
        pending_issue_books: 0,
        payment_due_books: 0,
        sale_amount: 0,
        paid_amount: 0,
        due_amount: 0,
        books: globalBreakdown
      });
    }

    // Calculate summary across filtered scope without double counting
    const schoolOnlyReports = schoolReports.filter((r) => !r.is_global_bucket);
    const warehouseBucket = schoolReports.find((r) => r.is_global_bucket);

    const summaryRemaining = filterSchoolId === 'GLOBAL'
      ? (warehouseBucket?.remaining_books || 0)
      : (filterSchoolId
        ? schoolOnlyReports.reduce((sum, r) => sum + r.remaining_books, 0)
        : (warehouseBucket?.remaining_books || 0) + schoolOnlyReports.reduce((sum, r) => sum + r.remaining_books, 0));

    const summarySold = filterSchoolId === 'GLOBAL'
      ? (warehouseBucket?.sold_books || 0)
      : schoolOnlyReports.reduce((sum, r) => sum + r.sold_books, 0);
    const summaryPending = filterSchoolId === 'GLOBAL'
      ? (warehouseBucket?.pending_issue_books || 0)
      : schoolOnlyReports.reduce((sum, r) => sum + r.pending_issue_books, 0);
    const summaryDeclined = filterSchoolId === 'GLOBAL'
      ? 0
      : schoolOnlyReports.reduce((sum, r) => sum + (r.declined_books || 0), 0);
    const summaryPaymentDueBooks = filterSchoolId === 'GLOBAL'
      ? (warehouseBucket?.payment_due_books || 0)
      : schoolOnlyReports.reduce((sum, r) => sum + r.payment_due_books, 0);
    const summarySaleAmount = filterSchoolId === 'GLOBAL'
      ? (warehouseBucket?.sale_amount || 0)
      : schoolOnlyReports.reduce((sum, r) => sum + r.sale_amount, 0);
    const summaryDueAmount = schoolOnlyReports.reduce((sum, r) => sum + r.due_amount, 0);

    return sendSuccess(res, {
      summary: {
        total_schools: schools.length,
        total_titles: (filterSchoolId && filterSchoolId !== 'GLOBAL')
          ? (schoolReports[0]?.total_titles || 0)
          : filteredItems.length,
        total_books: summaryRemaining + summarySold,
        remaining_books: summaryRemaining,
        sold_books: summarySold,
        due_books: summaryPending,
        pending_issue_books: summaryPending,
        declined_books: summaryDeclined,
        payment_due_books: summaryPaymentDueBooks,
        total_sale_amount: summarySaleAmount,
        total_due_amount: summaryDueAmount
      },
      schools: schoolReports
    }, 'School-wise book report generated successfully', 200);
  } catch (error) {
    console.error('[Reports Route Error - School Books]:', error);
    return sendError(res, 'Failed to generate school-wise book report', 500, error.message);
  }
});

// Stock addition & movement audit history across all warehouse items
router.get('/stock-logs', async (req, res) => {
  try {
    const { item_id, action_type, start_date, end_date, search } = req.query;
    const andConditions = [];

    if (item_id) {
      const parsedItemId = parseInt(item_id);
      if (!isNaN(parsedItemId)) andConditions.push({ item_id: parsedItemId });
    }

    if (action_type && action_type !== 'ALL') {
      andConditions.push({ action_type: action_type.trim().toUpperCase() });
    }

    if (start_date && start_date.trim() !== '') {
      const start = new Date(`${start_date.trim()}T00:00:00.000`);
      if (!isNaN(start.getTime())) andConditions.push({ createdAt: { [Op.gte]: start } });
    }

    if (end_date && end_date.trim() !== '') {
      const end = new Date(`${end_date.trim()}T23:59:59.999`);
      if (!isNaN(end.getTime())) andConditions.push({ createdAt: { [Op.lte]: end } });
    }

    if (search && search.trim() !== '') {
      const q = `%${search.trim()}%`;
      andConditions.push({
        [Op.or]: [
          { item_code: { [Op.like]: q } },
          { item_name: { [Op.like]: q } },
          { performed_by: { [Op.like]: q } },
          { remarks: { [Op.like]: q } }
        ]
      });
    }

    const whereClause = andConditions.length > 0 ? { [Op.and]: andConditions } : {};

    const logs = await ItemStockLog.findAll({
      where: whereClause,
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
      limit: 500
    });

    const totalAdded = logs.reduce((acc, l) => acc + (l.qty_change > 0 ? l.qty_change : 0), 0);
    const totalDeducted = logs.reduce((acc, l) => acc + (l.qty_change < 0 ? Math.abs(l.qty_change) : 0), 0);

    return sendSuccess(res, {
      summary: {
        logs_count: logs.length,
        total_added_units: totalAdded,
        total_deducted_units: totalDeducted
      },
      logs
    }, 'Stock logs fetched successfully', 200);
  } catch (error) {
    console.error('[Reports Route Error - Stock Logs]:', error);
    return sendError(res, 'Failed to fetch stock logs', 500, error.message);
  }
});

// Bundle-Wise & Student-Wise Delivery Report: per bundle, shows each student and which items were Issued, Pending, or Declined
router.get('/bundle-students', async (req, res) => {
  try {
    const { school_id, class_id, bundle_id } = req.query;
    const bundleWhere = {};

    if (school_id && school_id !== 'ALL' && school_id !== 'GLOBAL') {
      const parsedSid = parseInt(school_id);
      if (!isNaN(parsedSid)) bundleWhere.school_id = parsedSid;
    }
    if (class_id) {
      const parsedCid = parseInt(class_id.toString().replace(/[^0-9]/g, ''));
      if (!isNaN(parsedCid)) bundleWhere.class_id = parsedCid;
    }
    if (bundle_id && bundle_id !== 'ALL') {
      const parsedBid = parseInt(bundle_id);
      if (!isNaN(parsedBid)) bundleWhere.id = parsedBid;
    }

    const bundles = await BookBundle.findAll({
      where: bundleWhere,
      order: [['school_name', 'ASC'], ['class_id', 'ASC'], ['id', 'DESC']],
      raw: true
    });

    if (bundles.length === 0) {
      return sendSuccess(res, { bundles: [] }, 'No bundles found for selected filters', 200);
    }

    const bundleIds = bundles.map((b) => b.id);
    const schoolIds = [...new Set(bundles.map((b) => b.school_id))];
    const classIds = [...new Set(bundles.map((b) => b.class_id))];

    const [bundleItems, students] = await Promise.all([
      BookBundleItem.findAll({
        where: { bundle_id: bundleIds },
        order: [['id', 'ASC']],
        raw: true
      }),
      Student.findAll({
        where: {
          school_id: schoolIds,
          class_id: classIds
        },
        order: [['class_id', 'ASC'], ['section_id', 'ASC'], ['student_name', 'ASC']],
        raw: true
      })
    ]);

    const studentPks = students.map((s) => s.id);
    const studentItems = studentPks.length > 0
      ? await StudentItem.findAll({
          where: { student_pk: studentPks },
          order: [['id', 'ASC']],
          raw: true
        })
      : [];

    const bundleItemsByBundle = new Map();
    for (const bi of bundleItems) {
      if (!bundleItemsByBundle.has(bi.bundle_id)) bundleItemsByBundle.set(bi.bundle_id, []);
      bundleItemsByBundle.get(bi.bundle_id).push(bi);
    }

    const itemsByStudentPk = new Map();
    for (const si of studentItems) {
      if (!itemsByStudentPk.has(si.student_pk)) itemsByStudentPk.set(si.student_pk, []);
      itemsByStudentPk.get(si.student_pk).push(si);
    }

    const bundleReports = bundles.map((b) => {
      const bItems = bundleItemsByBundle.get(b.id) || [];
      const matchingStudents = students.filter(
        (s) => Number(s.school_id) === Number(b.school_id) && Number(s.class_id) === Number(b.class_id)
      );

      let assignedCount = 0;
      let fullyDeliveredCount = 0;
      let pendingDeliveryCount = 0;
      let totalPaid = 0;
      let totalDue = 0;

      const studentRows = matchingStudents.map((s) => {
        const isAssigned = Number(s.bundle_id) === Number(b.id);
        if (isAssigned) assignedCount += 1;

        const sItems = itemsByStudentPk.get(s.id) || [];
        const sItemByCode = new Map();
        for (const si of sItems) {
          const code = (si.item_code || '').toString().trim().toUpperCase();
          if (code) sItemByCode.set(code, si);
        }

        const issuedItems = [];
        const pendingItems = [];
        const declinedItems = [];
        const itemStatuses = {};

        for (const bi of bItems) {
          const code = (bi.item_code || '').toString().trim().toUpperCase();
          const match = sItemByCode.get(code);
          if (!match) {
            itemStatuses[code] = isAssigned ? 'PENDING' : 'NOT_ASSIGNED';
            if (isAssigned) {
              pendingItems.push({ item_code: code, item_name: bi.item_name, item_type: bi.item_type });
            }
            continue;
          }
          const st = resolveItemStatus(match);
          itemStatuses[code] = st;
          const summaryEntry = {
            item_code: code,
            item_name: bi.item_name || match.item_name,
            item_type: bi.item_type || match.item_type,
            qty: parseInt(match.qty) || 1
          };
          if (st === 'ISSUED') issuedItems.push(summaryEntry);
          else if (st === 'DECLINED') declinedItems.push(summaryEntry);
          else pendingItems.push(summaryEntry);
        }

        if (isAssigned) {
          if (pendingItems.length === 0 && issuedItems.length > 0) fullyDeliveredCount += 1;
          else if (pendingItems.length > 0) pendingDeliveryCount += 1;
        }

        totalPaid += parseFloat(s.paid_amount) || 0;
        totalDue += parseFloat(s.due_amount) || 0;

        return {
          id: s.id,
          student_id: s.student_id,
          student_name: s.student_name,
          section: s.section || 'A',
          assigned: isAssigned,
          bundle_code: s.bundle_code || null,
          net_payable: parseFloat(s.net_payable) || 0,
          paid_amount: parseFloat(s.paid_amount) || 0,
          due_amount: parseFloat(s.due_amount) || 0,
          payment_status: s.payment_status || 'UNPAID',
          issued_count: issuedItems.length,
          pending_count: pendingItems.length,
          declined_count: declinedItems.length,
          issued_items: issuedItems,
          pending_items: pendingItems,
          declined_items: declinedItems,
          item_statuses: itemStatuses
        };
      });

      return {
        ...b,
        items: bItems,
        summary: {
          total_students: matchingStudents.length,
          assigned_students: assignedCount,
          fully_delivered_students: fullyDeliveredCount,
          pending_delivery_students: pendingDeliveryCount,
          total_paid: Math.round(totalPaid * 100) / 100,
          total_due: Math.round(totalDue * 100) / 100
        },
        students: studentRows
      };
    });

    return sendSuccess(res, { bundles: bundleReports }, 'Bundle-wise student report fetched successfully', 200);
  } catch (error) {
    console.error('[Reports Route Error - Bundle Students]:', error);
    return sendError(res, 'Failed to fetch bundle-wise student report', 500, error.message);
  }
});

// Student-Wise Report: Complete per-student items, payment mode, fees, and status breakdown
router.get('/student-wise', async (req, res) => {
  try {
    const {
      school_id,
      class_id,
      section_id,
      payment_status,
      payment_mode,
      start_date,
      end_date,
      search
    } = req.query;

    const andConditions = [];
    if (school_id && school_id !== 'ALL') {
      const parsedSid = parseInt(school_id);
      if (!isNaN(parsedSid)) andConditions.push({ school_id: parsedSid });
    }
    if (class_id) {
      const parsedCid = parseInt(class_id.toString().replace(/[^0-9]/g, ''));
      if (!isNaN(parsedCid)) andConditions.push({ class_id: parsedCid });
    }
    if (section_id) {
      const secStr = section_id.toString().trim().toUpperCase();
      const secMap = { '1': 'A', '2': 'B', '3': 'C', '4': 'D' };
      andConditions.push({ section: secMap[secStr] || secStr });
    }
    if (payment_status && payment_status !== 'ALL') {
      andConditions.push({ payment_status: payment_status.trim().toUpperCase() });
    }
    if (payment_mode && payment_mode !== 'ALL') {
      andConditions.push({ payment_mode: payment_mode.trim().toUpperCase() });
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
          { student_name: { [Op.like]: q } },
          { student_id: { [Op.like]: q } },
          { father_name: { [Op.like]: q } },
          { school_name: { [Op.like]: q } },
          { transaction_no: { [Op.like]: q } }
        ]
      });
    }

    const whereClause = andConditions.length > 0 ? { [Op.and]: andConditions } : {};
    const students = await Student.findAll({
      where: whereClause,
      order: [['entry_date', 'DESC'], ['school_name', 'ASC'], ['class_id', 'ASC'], ['student_name', 'ASC']]
    });

    const studentItemsMap = await getStudentItemsMap(students.map((s) => s.id));

    const summary = {
      total_students: students.length,
      total_gross: 0,
      total_concession: 0,
      total_net_payable: 0,
      total_paid: 0,
      total_due: 0,
      paid_count: 0,
      partial_count: 0,
      unpaid_count: 0,
      total_issued_qty: 0,
      total_pending_qty: 0,
      total_declined_qty: 0,
      payment_mode_totals: {}
    };

    const studentRows = students.map((s) => {
      const items = normalizeChecklistWithStatus(
        studentItemsMap.get(s.id) || [],
        new Set(),
        s.bundle_id ? { id: s.bundle_id, bundle_code: s.bundle_code } : null
      );
      const counts = summarizeChecklistStatuses(items);
      const issuedQty = items
        .filter((it) => it.item_status === 'ISSUED')
        .reduce((sum, it) => sum + (parseInt(it.qty) || 1), 0);
      const pendingQty = items
        .filter((it) => it.item_status === 'PENDING')
        .reduce((sum, it) => sum + (parseInt(it.qty) || 1), 0);
      const declinedQty = items
        .filter((it) => it.item_status === 'DECLINED')
        .reduce((sum, it) => sum + (parseInt(it.qty) || 1), 0);

      const gross = parseFloat(s.total_payment) || 0;
      const conc = parseFloat(s.concession) || 0;
      const net = parseFloat(s.net_payable) || 0;
      const paid = parseFloat(s.paid_amount) || 0;
      const due = parseFloat(s.due_amount) || 0;
      const mode = (s.payment_mode || 'CASH').toUpperCase();
      const payStatus = s.payment_status || 'UNPAID';

      summary.total_gross += gross;
      summary.total_concession += conc;
      summary.total_net_payable += net;
      summary.total_paid += paid;
      summary.total_due += due;
      summary.total_issued_qty += issuedQty;
      summary.total_pending_qty += pendingQty;
      summary.total_declined_qty += declinedQty;
      if (payStatus === 'PAID') summary.paid_count += 1;
      else if (payStatus === 'PARTIAL') summary.partial_count += 1;
      else summary.unpaid_count += 1;

      if (paid > 0) {
        summary.payment_mode_totals[mode] = Math.round(((summary.payment_mode_totals[mode] || 0) + paid) * 100) / 100;
      }

      return {
        id: s.id,
        entry_date: s.entry_date,
        school_id: s.school_id,
        school_name: s.school_name,
        class_id: s.class_id,
        class_grade: s.class_grade,
        section: s.section || 'A',
        student_id: s.student_id,
        student_name: s.student_name,
        father_name: s.father_name,
        email: s.email,
        bundle_id: s.bundle_id || null,
        bundle_code: s.bundle_code || null,
        bundle_name: s.bundle_name || null,
        total_payment: gross,
        concession: conc,
        concession_reason: s.concession_reason || '',
        net_payable: net,
        paid_amount: paid,
        due_amount: due,
        payment_status: payStatus,
        payment_mode: mode,
        transaction_no: s.transaction_no || '',
        remarks: s.remarks || '',
        issued_count: counts.issued_count,
        pending_count: counts.pending_count,
        declined_count: counts.declined_count,
        issued_qty: issuedQty,
        pending_qty: pendingQty,
        declined_qty: declinedQty,
        items_checklist: items
      };
    });

    summary.total_gross = Math.round(summary.total_gross * 100) / 100;
    summary.total_concession = Math.round(summary.total_concession * 100) / 100;
    summary.total_net_payable = Math.round(summary.total_net_payable * 100) / 100;
    summary.total_paid = Math.round(summary.total_paid * 100) / 100;
    summary.total_due = Math.round(summary.total_due * 100) / 100;

    return sendSuccess(res, { summary, students: studentRows }, 'Student-wise report fetched successfully', 200);
  } catch (error) {
    console.error('[Reports Route Error - Student Wise]:', error);
    return sendError(res, 'Failed to fetch student-wise report', 500, error.message);
  }
});

// School-Wise Sale Report (Class-Wise & Date-Wise)
router.get('/school-sales', async (req, res) => {
  try {
    const { school_id, class_id, start_date, end_date } = req.query;

    const andConditions = [];
    if (school_id && school_id !== 'ALL') {
      const parsedSid = parseInt(school_id);
      if (!isNaN(parsedSid)) andConditions.push({ school_id: parsedSid });
    }
    if (class_id) {
      const parsedCid = parseInt(class_id.toString().replace(/[^0-9]/g, ''));
      if (!isNaN(parsedCid)) andConditions.push({ class_id: parsedCid });
    }
    if (start_date && end_date) {
      andConditions.push({ entry_date: { [Op.between]: [start_date, end_date] } });
    } else if (start_date) {
      andConditions.push({ entry_date: { [Op.gte]: start_date } });
    } else if (end_date) {
      andConditions.push({ entry_date: { [Op.lte]: end_date } });
    }

    const whereClause = andConditions.length > 0 ? { [Op.and]: andConditions } : {};
    const students = await Student.findAll({
      where: whereClause,
      order: [['school_name', 'ASC'], ['class_id', 'ASC'], ['entry_date', 'DESC']],
      raw: true
    });

    const studentIds = students.map((s) => s.id);
    const allItems = studentIds.length > 0
      ? await StudentItem.findAll({
          where: { student_pk: studentIds },
          attributes: ['student_pk', 'qty', 'status'],
          raw: true
        })
      : [];

    const issuedQtyByStudent = new Map();
    for (const it of allItems) {
      if (resolveItemStatus(it) === 'ISSUED') {
        const prev = issuedQtyByStudent.get(it.student_pk) || 0;
        issuedQtyByStudent.set(it.student_pk, prev + (parseInt(it.qty) || 1));
      }
    }

    const groupedMap = new Map();
    const schoolMap = new Map();
    const summary = {
      total_schools: 0,
      total_classes: 0,
      total_students: students.length,
      total_items_sold: 0,
      total_gross: 0,
      total_concession: 0,
      total_net_sale: 0,
      total_paid: 0,
      total_due: 0,
      payment_mode_totals: {}
    };

    const classSet = new Set();

    for (const s of students) {
      const sid = Number(s.school_id);
      const cid = Number(s.class_id);
      const sDate = s.entry_date || 'N/A';
      const key = `${sid}::${cid}::${sDate}`;

      const itemsSold = issuedQtyByStudent.get(s.id) || 0;
      const gross = parseFloat(s.total_payment) || 0;
      const conc = parseFloat(s.concession) || 0;
      const net = parseFloat(s.net_payable) || 0;
      const paid = parseFloat(s.paid_amount) || 0;
      const due = parseFloat(s.due_amount) || 0;
      const mode = (s.payment_mode || 'CASH').toUpperCase();

      classSet.add(`${sid}::${cid}`);
      summary.total_items_sold += itemsSold;
      summary.total_gross += gross;
      summary.total_concession += conc;
      summary.total_net_sale += net;
      summary.total_paid += paid;
      summary.total_due += due;
      if (paid > 0) {
        summary.payment_mode_totals[mode] = Math.round(((summary.payment_mode_totals[mode] || 0) + paid) * 100) / 100;
      }

      if (!groupedMap.has(key)) {
        groupedMap.set(key, {
          school_id: sid,
          school_name: s.school_name,
          class_id: cid,
          class_grade: s.class_grade || `Class ${cid}`,
          sale_date: sDate,
          students_count: 0,
          items_sold_qty: 0,
          gross_amount: 0,
          concession_amount: 0,
          net_sale_amount: 0,
          paid_amount: 0,
          due_amount: 0,
          payment_modes: {}
        });
      }

      const row = groupedMap.get(key);
      row.students_count += 1;
      row.items_sold_qty += itemsSold;
      row.gross_amount += gross;
      row.concession_amount += conc;
      row.net_sale_amount += net;
      row.paid_amount += paid;
      row.due_amount += due;
      if (paid > 0) {
        row.payment_modes[mode] = Math.round(((row.payment_modes[mode] || 0) + paid) * 100) / 100;
      }

      if (!schoolMap.has(sid)) {
        schoolMap.set(sid, {
          school_id: sid,
          school_name: s.school_name,
          students_count: 0,
          items_sold_qty: 0,
          gross_amount: 0,
          concession_amount: 0,
          net_sale_amount: 0,
          paid_amount: 0,
          due_amount: 0,
          classes_map: new Map()
        });
      }
      const sch = schoolMap.get(sid);
      sch.students_count += 1;
      sch.items_sold_qty += itemsSold;
      sch.gross_amount += gross;
      sch.concession_amount += conc;
      sch.net_sale_amount += net;
      sch.paid_amount += paid;
      sch.due_amount += due;

      if (!sch.classes_map.has(cid)) {
        sch.classes_map.set(cid, {
          class_id: cid,
          class_grade: s.class_grade || `Class ${cid}`,
          students_count: 0,
          items_sold_qty: 0,
          gross_amount: 0,
          concession_amount: 0,
          net_sale_amount: 0,
          paid_amount: 0,
          due_amount: 0
        });
      }
      const cls = sch.classes_map.get(cid);
      cls.students_count += 1;
      cls.items_sold_qty += itemsSold;
      cls.gross_amount += gross;
      cls.concession_amount += conc;
      cls.net_sale_amount += net;
      cls.paid_amount += paid;
      cls.due_amount += due;
    }

    const rows = Array.from(groupedMap.values()).map((r) => ({
      ...r,
      gross_amount: Math.round(r.gross_amount * 100) / 100,
      concession_amount: Math.round(r.concession_amount * 100) / 100,
      net_sale_amount: Math.round(r.net_sale_amount * 100) / 100,
      paid_amount: Math.round(r.paid_amount * 100) / 100,
      due_amount: Math.round(r.due_amount * 100) / 100
    }));

    const schools = Array.from(schoolMap.values()).map((sch) => ({
      school_id: sch.school_id,
      school_name: sch.school_name,
      students_count: sch.students_count,
      items_sold_qty: sch.items_sold_qty,
      gross_amount: Math.round(sch.gross_amount * 100) / 100,
      concession_amount: Math.round(sch.concession_amount * 100) / 100,
      net_sale_amount: Math.round(sch.net_sale_amount * 100) / 100,
      paid_amount: Math.round(sch.paid_amount * 100) / 100,
      due_amount: Math.round(sch.due_amount * 100) / 100,
      classes: Array.from(sch.classes_map.values()).map((c) => ({
        ...c,
        gross_amount: Math.round(c.gross_amount * 100) / 100,
        concession_amount: Math.round(c.concession_amount * 100) / 100,
        net_sale_amount: Math.round(c.net_sale_amount * 100) / 100,
        paid_amount: Math.round(c.paid_amount * 100) / 100,
        due_amount: Math.round(c.due_amount * 100) / 100
      }))
    }));

    summary.total_schools = schools.length;
    summary.total_classes = classSet.size;
    summary.total_gross = Math.round(summary.total_gross * 100) / 100;
    summary.total_concession = Math.round(summary.total_concession * 100) / 100;
    summary.total_net_sale = Math.round(summary.total_net_sale * 100) / 100;
    summary.total_paid = Math.round(summary.total_paid * 100) / 100;
    summary.total_due = Math.round(summary.total_due * 100) / 100;

    return sendSuccess(res, { summary, schools, rows }, 'School-wise sale report fetched successfully', 200);
  } catch (error) {
    console.error('[Reports Route Error - School Sales]:', error);
    return sendError(res, 'Failed to fetch school-wise sale report', 500, error.message);
  }
});

module.exports = router;
