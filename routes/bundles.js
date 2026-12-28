const express = require('express');
const router = express.Router();
const { Op } = require('sequelize');
const {
  sequelize,
  BookBundle,
  BookBundleItem,
  BookBundleLog,
  School,
  Item,
  Student,
  ItemStockLog,
  ClassGrade
} = require('../models');
const { sendSuccess, sendError } = require('../utils/response');
const { syncStockDelta, extractActorName } = require('../utils/inventoryStock');
const {
  computeItemPricing,
  normalizeChecklistWithStatus,
  getStudentItemsMap,
  replaceStudentItemsRows,
  getBundleItemsMap,
  replaceBookBundleItemsRows,
  syncBundlePerItemDelta
} = require('../utils/studentItemsHelper');

// Deduct stock from Main Warehouse directly when packing Book Bundles
async function packBundleStock({
  school,
  bundleItems,
  bundleQty,
  staffName = null,
  actor = 'Admin',
  bundleName = 'Book Bundle',
  transaction
}) {
  if (!bundleQty || bundleQty <= 0) return;

  for (const entry of bundleItems) {
    const item = await Item.findByPk(entry.item_id, { transaction });
    if (!item) {
      throw new Error(`Item "${entry.name}" (${entry.item_code}) no longer exists in inventory.`);
    }

    const needed = bundleQty * (parseInt(entry.qty_per_bundle) || 1);
    const warehouseStock = parseInt(item.stock_qty) || 0;
    const deducted = Math.min(warehouseStock, needed);
    const shortage = Math.max(0, needed - deducted);

    entry.due_qty = (parseInt(entry.due_qty) || 0) + shortage;

    const nextWarehouseStock = warehouseStock - deducted;
    await item.update({ stock_qty: nextWarehouseStock }, { transaction });

    if (deducted > 0 || shortage > 0) {
      await ItemStockLog.create({
        item_id: item.id,
        item_code: item.item_code,
        item_name: item.name,
        action_type: 'DISPATCH_OUT',
        qty_change: -deducted,
        previous_stock: warehouseStock,
        new_stock: nextWarehouseStock,
        performed_by: actor,
        remarks: `Bundle packed (${bundleName} x${bundleQty}) for ${school.name}${shortage > 0 ? ` | Stock Due: ${shortage}` : ''}${staffName ? ` | Staff: ${staffName}` : ''}`
      }, { transaction });
    }
  }
}

// Apply a BookBundle directly onto a student record and sync SQL StudentItem + BookBundleItem rows
async function applyBundleToStudentRecord({ bundle, student, actorName = 'Staff', staffName = null }) {
  const [bundleItemsMap, studentItemsMap] = await Promise.all([
    getBundleItemsMap([bundle.id]),
    getStudentItemsMap([student.id])
  ]);
  const bundleItems = bundleItemsMap.get(bundle.id) || [];
  const oldItems = (studentItemsMap.get(student.id) || []).map((it) => ({ ...it }));
  const wasAlreadyAssigned = Number(student.bundle_id) === Number(bundle.id)
    && oldItems.some((it) => it && (it.purchased === true || it.status === 'YES' || it.item_status === 'ISSUED') && (it.source_type === 'BUNDLE' || !it.source_type));

  const existingByCode = new Map();
  for (const it of oldItems) {
    if (!it) continue;
    const code = (it.code || it.item_code || '').toString().trim().toUpperCase();
    if (code) existingByCode.set(code, { ...it });
  }

  const bundleCodes = new Set();
  const nextItems = [];

  // Place bundle items in Section 1 (source_type: BUNDLE) with status ISSUED
  for (const bItem of bundleItems) {
    const code = (bItem.item_code || bItem.code || '').toString().trim().toUpperCase();
    if (!code) continue;
    bundleCodes.add(code);

    const qty = Math.max(1, parseInt(bItem.qty_per_bundle) || 1);
    const price = parseFloat(bItem.price) || 0;
    const isTaxable = Boolean(bItem.is_taxable || parseFloat(bItem.tax_rate) > 0);
    const taxRate = parseFloat(bItem.tax_rate) || 0;
    const pricing = computeItemPricing(price, qty, isTaxable, taxRate);
    const prevEntry = existingByCode.get(code) || {};

    nextItems.push({
      ...prevEntry,
      item_id: bItem.item_id || prevEntry.item_id || null,
      code,
      name: bItem.item_name || bItem.name,
      short_name: bItem.short_name || null,
      item_type: bItem.item_type || 'BOOK',
      subject: bItem.subject || '-',
      source_type: 'BUNDLE',
      price,
      is_taxable: pricing.is_taxable,
      tax_rate: pricing.tax_rate,
      tax_amount: pricing.tax_amount,
      qty,
      purchased: true,
      item_status: 'ISSUED',
      status: 'YES',
      reason: `Issued (${bundle.bundle_code})`,
      bundle_id: bundle.id,
      bundle_code: bundle.bundle_code,
      subtotal: pricing.total_amount
    });
  }

  // Keep any non-bundle catalog items cleanly in Section 2 (source_type: OTHER)
  for (const it of oldItems) {
    const code = (it.code || it.item_code || '').toString().trim().toUpperCase();
    if (!code || bundleCodes.has(code)) continue;
    nextItems.push({
      ...it,
      source_type: 'OTHER'
    });
  }

  const normalizedNext = normalizeChecklistWithStatus(nextItems, bundleCodes, bundle);
  const newTotalPayment = normalizedNext.reduce((sum, it) => sum + (parseFloat(it.subtotal) || 0), 0);
  const concession = Math.max(0, parseFloat(student.concession) || 0);
  const newNetPayable = Math.max(0, newTotalPayment - concession);
  const paidAmount = Math.max(0, parseFloat(student.paid_amount) || 0);
  const newDueAmount = Math.max(0, newNetPayable - paidAmount);

  let paymentStatus = 'UNPAID';
  if (newDueAmount === 0 && newNetPayable > 0) paymentStatus = 'PAID';
  else if (paidAmount > 0 && newDueAmount > 0) paymentStatus = 'PARTIAL';

  await student.update({
    bundle_id: bundle.id,
    bundle_code: bundle.bundle_code,
    bundle_name: bundle.bundle_name,
    total_payment: newTotalPayment,
    net_payable: newNetPayable,
    due_amount: newDueAmount,
    payment_status: paymentStatus
  });

  await replaceStudentItemsRows(student, normalizedNext, { actorName });

  await syncStockDelta(student.school_id, oldItems, normalizedNext, {
    performedBy: actorName,
    staffName,
    skipBundleSource: true,
    remarks: `Bundle applied (${bundle.bundle_code}): ${student.student_name} (${student.student_id})`
  });

  // Update per-item remaining/issued quantities on book_bundle_items rows
  await syncBundlePerItemDelta(bundle.id, oldItems, normalizedNext);

  if (!wasAlreadyAssigned) {
    const prevRem = parseInt(bundle.remaining_qty) || 0;
    const nextRem = Math.max(0, prevRem - 1);
    await bundle.update({
      issued_qty: (parseInt(bundle.issued_qty) || 0) + 1
    });

    await BookBundleLog.create({
      bundle_id: bundle.id,
      bundle_code: bundle.bundle_code,
      bundle_name: bundle.bundle_name,
      school_id: bundle.school_id,
      school_name: bundle.school_name,
      class_id: bundle.class_id,
      class_grade: bundle.class_grade,
      action_type: 'STUDENT_ISSUED',
      qty_change: -1,
      previous_qty: prevRem,
      new_qty: nextRem,
      student_pk: student.id,
      student_id: student.student_id,
      student_name: student.student_name,
      staff_name: staffName || null,
      performed_by: actorName || 'Staff',
      remarks: `Issued bundle to ${student.student_name} (${student.student_id})`
    });
  }

  return {
    student,
    bundle,
    total_payment: newTotalPayment,
    net_payable: newNetPayable,
    due_amount: newDueAmount,
    payment_status: paymentStatus
  };
}

// Fetch enrolled student count for a school + class (used to suggest bundle prepare_qty)
router.get('/student-count', async (req, res) => {
  try {
    const parsedSchoolId = parseInt(req.query.school_id);
    const parsedClassId = parseInt(req.query.class_id);
    if (isNaN(parsedSchoolId) || isNaN(parsedClassId)) {
      return sendSuccess(res, { student_count: 0 }, 'Provide school_id and class_id', 200);
    }

    const studentCount = await Student.count({
      where: {
        school_id: parsedSchoolId,
        class_id: parsedClassId
      }
    });

    return sendSuccess(res, { student_count: studentCount }, 'Student count fetched', 200);
  } catch (error) {
    return sendError(res, 'Failed to fetch student count', 500, error.message);
  }
});

// Fetch all book bundles with optional school_id, class_id, and text filters
router.get('/', async (req, res) => {
  try {
    const { school_id, class_id, search } = req.query;
    const andConditions = [];

    if (school_id && school_id !== 'ALL') {
      const parsedSid = parseInt(school_id);
      if (!isNaN(parsedSid)) andConditions.push({ school_id: parsedSid });
    }

    if (class_id) {
      const parsedCid = parseInt(class_id.toString().replace(/[^0-9]/g, ''));
      if (!isNaN(parsedCid)) andConditions.push({ class_id: parsedCid });
    }

    if (search && search.trim() !== '') {
      const q = `%${search.trim()}%`;
      andConditions.push({
        [Op.or]: [
          { bundle_name: { [Op.like]: q } },
          { bundle_code: { [Op.like]: q } },
          { school_name: { [Op.like]: q } },
          { class_grade: { [Op.like]: q } }
        ]
      });
    }

    const whereClause = andConditions.length > 0 ? { [Op.and]: andConditions } : {};
    const bundles = await BookBundle.findAll({
      where: whereClause,
      order: [['school_id', 'ASC'], ['class_id', 'ASC'], ['id', 'DESC']]
    });

    const bundleItemsMap = await getBundleItemsMap(bundles.map((b) => b.id));
    const formatted = bundles.map((b) => {
      const json = b.toJSON();
      const childItems = bundleItemsMap.get(b.id) || [];
      return {
        ...json,
        items: childItems,
        items_json: childItems
      };
    });

    const summary = formatted.reduce((acc, b) => {
      acc.total_bundles += 1;
      acc.total_prepared += parseInt(b.prepared_qty) || 0;
      acc.total_remaining += parseInt(b.remaining_qty) || 0;
      acc.total_issued += parseInt(b.issued_qty) || 0;
      return acc;
    }, {
      total_bundles: 0,
      total_prepared: 0,
      total_remaining: 0,
      total_issued: 0
    });

    return sendSuccess(res, { summary, bundles: formatted }, 'Book bundles fetched successfully', 200);
  } catch (error) {
    return sendError(res, 'Failed to fetch book bundles', 500, error.message);
  }
});

// Create a new School + Class book bundle and optionally pack N bundles from stock
router.post('/', async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const {
      school_id,
      class_id,
      bundle_name,
      bundle_code,
      items,
      prepare_qty = 0,
      stock_source = 'WAREHOUSE',
      staff_name,
      notes
    } = req.body;

    const parsedSchoolId = parseInt(school_id);
    const parsedClassId = parseInt(class_id);
    if (isNaN(parsedSchoolId) || isNaN(parsedClassId)) {
      await transaction.rollback();
      return sendError(res, 'Valid school_id and class_id are required', 400);
    }

    const school = await School.findByPk(parsedSchoolId, { transaction });
    if (!school) {
      await transaction.rollback();
      return sendError(res, 'Selected school not found', 404);
    }

    const classMaster = await ClassGrade.findOne({
      where: {
        [Op.or]: [{ id: parsedClassId }, { class_number: parsedClassId }]
      },
      transaction
    });
    const resolvedClassId = classMaster ? classMaster.id : parsedClassId;
    const resolvedClassGrade = classMaster ? classMaster.name : `Class ${parsedClassId}`;

    if (!Array.isArray(items) || items.length === 0) {
      await transaction.rollback();
      return sendError(res, 'Please select at least one book/item for this bundle', 400);
    }

    const resolvedBundleItems = [];
    for (const rawEntry of items) {
      const itemId = parseInt(rawEntry.item_id);
      const qtyPerBundle = Math.max(1, parseInt(rawEntry.qty_per_bundle || rawEntry.qty) || 1);
      if (isNaN(itemId)) continue;

      const item = await Item.findByPk(itemId, { transaction });
      if (!item) {
        await transaction.rollback();
        return sendError(res, `Item #${itemId} not found in inventory`, 404);
      }

      resolvedBundleItems.push({
        item_id: item.id,
        item_code: item.item_code,
        name: item.name,
        short_name: item.short_name || null,
        item_type: item.item_type,
        subject: item.subject || '-',
        price: parseFloat(item.price) || 0,
        is_taxable: Boolean(item.is_taxable || parseFloat(item.tax_rate) > 0),
        tax_rate: parseFloat(item.tax_rate) || 0,
        qty_per_bundle: qtyPerBundle
      });
    }

    if (resolvedBundleItems.length === 0) {
      await transaction.rollback();
      return sendError(res, 'Please select at least one valid book/item', 400);
    }

    const bundlePrice = resolvedBundleItems.reduce(
      (sum, it) => sum + computeItemPricing(it.price, it.qty_per_bundle, it.is_taxable, it.tax_rate).total_amount,
      0
    );

    const parsedPrepareQty = Math.max(0, parseInt(prepare_qty) || 0);
    let cleanName = (bundle_name && bundle_name.toString().trim()) ? bundle_name.toString().trim() : '';
    if (!cleanName) {
      const existingClassCount = await BookBundle.count({
        where: { school_id: school.id, class_id: resolvedClassId },
        transaction
      });
      let seq = existingClassCount + 1;
      let candidate = `${school.code}-C${resolvedClassId}-${String(seq).padStart(3, '0')}`;
      while (await BookBundle.findOne({ where: { bundle_name: candidate }, transaction })) {
        seq += 1;
        candidate = `${school.code}-C${resolvedClassId}-${String(seq).padStart(3, '0')}`;
      }
      cleanName = candidate;
    }

    let cleanCode = (bundle_code && bundle_code.toString().trim())
      ? bundle_code.toString().trim().toUpperCase()
      : `BND-${school.code}-C${resolvedClassId}-${Date.now().toString().slice(-4)}`;

    const dupCode = await BookBundle.findOne({ where: { bundle_code: cleanCode }, transaction });
    if (dupCode) {
      cleanCode = `${cleanCode}-${Math.floor(10 + Math.random() * 90)}`;
    }

    if (parsedPrepareQty > 0) {
      await packBundleStock({
        school,
        bundleItems: resolvedBundleItems,
        bundleQty: parsedPrepareQty,
        stockSource: stock_source,
        staffName: staff_name ? staff_name.toString().trim() : null,
        actor: extractActorName(req),
        bundleName: cleanName,
        transaction
      });
    }

    const created = await BookBundle.create({
      bundle_code: cleanCode,
      bundle_name: cleanName,
      school_id: school.id,
      school_name: school.name,
      class_id: resolvedClassId,
      class_grade: resolvedClassGrade,
      bundle_price: bundlePrice,
      prepared_qty: parsedPrepareQty,
      remaining_qty: parsedPrepareQty,
      issued_qty: 0,
      notes: notes ? notes.toString().trim() : null,
      status: 'ACTIVE'
    }, { transaction });

    const createdItems = await replaceBookBundleItemsRows(created, resolvedBundleItems, {
      preparedQty: parsedPrepareQty,
      transaction
    });

    await BookBundleLog.create({
      bundle_id: created.id,
      bundle_code: created.bundle_code,
      bundle_name: created.bundle_name,
      school_id: school.id,
      school_name: school.name,
      class_id: resolvedClassId,
      class_grade: resolvedClassGrade,
      action_type: 'BUNDLE_CREATED',
      qty_change: parsedPrepareQty,
      previous_qty: 0,
      new_qty: parsedPrepareQty,
      staff_name: staff_name ? staff_name.toString().trim() : null,
      performed_by: extractActorName(req),
      remarks: parsedPrepareQty > 0
        ? `Bundle created & packed ${parsedPrepareQty} set(s) from ${stock_source}`
        : 'Bundle template created (0 sets packed initially)'
    }, { transaction });

    await transaction.commit();
    return sendSuccess(
      res,
      {
        ...created.toJSON(),
        items: createdItems,
        items_json: createdItems
      },
      `Bundle "${created.bundle_name}" created (${parsedPrepareQty} bundle(s) prepared)!`,
      201
    );
  } catch (error) {
    await transaction.rollback();
    return sendError(res, error.message || 'Failed to create book bundle', 400, error.message);
  }
});

// Pack additional bundles for an existing bundle definition
router.post('/:id/prepare', async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const bundle = await BookBundle.findByPk(req.params.id, { transaction });
    if (!bundle) {
      await transaction.rollback();
      return sendError(res, 'Book bundle not found', 404);
    }

    const rawItemQtys = req.body.item_quantities && typeof req.body.item_quantities === 'object'
      ? req.body.item_quantities
      : null;
    const addQty = parseInt(req.body.add_qty);
    const stockSource = req.body.stock_source || 'WAREHOUSE';
    const staffName = req.body.staff_name ? req.body.staff_name.toString().trim() : null;

    if (!rawItemQtys && (isNaN(addQty) || addQty <= 0)) {
      await transaction.rollback();
      return sendError(res, 'Please enter a valid positive number of bundles to pack', 400);
    }

    const school = await School.findByPk(bundle.school_id, { transaction });
    if (!school) {
      await transaction.rollback();
      return sendError(res, 'Target school not found', 404);
    }

    const bundleItemRows = await BookBundleItem.findAll({
      where: { bundle_id: bundle.id },
      transaction
    });

    if (rawItemQtys) {
      const normalizedMap = {};
      for (const [k, v] of Object.entries(rawItemQtys)) {
        const q = Math.max(0, parseInt(v) || 0);
        if (q > 0) normalizedMap[k.toString().trim().toUpperCase()] = q;
      }

      const addedSummary = [];
      let totalUnitsAdded = 0;
      let minRemainingSets = Infinity;

      for (const row of bundleItemRows) {
        const code = (row.item_code || '').toString().trim().toUpperCase();
        const unitAdd = normalizedMap[code] || 0;
        let nextRem = parseInt(row.remaining_qty) || 0;

        if (unitAdd > 0) {
          const item = await Item.findByPk(row.item_id, { transaction });
          if (!item) {
            throw new Error(`Item "${row.item_name}" (${row.item_code}) no longer exists in inventory.`);
          }
          const warehouseStock = parseInt(item.stock_qty) || 0;
          const deducted = Math.min(warehouseStock, unitAdd);
          const shortage = Math.max(0, unitAdd - deducted);
          const nextWarehouseStock = warehouseStock - deducted;

          await item.update({ stock_qty: nextWarehouseStock }, { transaction });

          if (deducted > 0 || shortage > 0) {
            await ItemStockLog.create({
              item_id: item.id,
              item_code: item.item_code,
              item_name: item.name,
              action_type: 'DISPATCH_OUT',
              qty_change: -deducted,
              previous_stock: warehouseStock,
              new_stock: nextWarehouseStock,
              performed_by: extractActorName(req),
              remarks: `Bundle extra items packed (${bundle.bundle_name}: ${item.name} +${unitAdd}) for ${school.name}${shortage > 0 ? ` | Stock Due: ${shortage}` : ''}${staffName ? ` | Staff: ${staffName}` : ''}`
            }, { transaction });
          }

          nextRem += unitAdd;
          await row.update({
            prepared_qty: (parseInt(row.prepared_qty) || 0) + unitAdd,
            remaining_qty: nextRem,
            due_qty: (parseInt(row.due_qty) || 0) + shortage
          }, { transaction });

          addedSummary.push(`${row.item_name} +${unitAdd}`);
          totalUnitsAdded += unitAdd;
        }

        const qtyPer = Math.max(1, parseInt(row.qty_per_bundle) || 1);
        minRemainingSets = Math.min(minRemainingSets, Math.floor(nextRem / qtyPer));
      }

      if (totalUnitsAdded <= 0) {
        await transaction.rollback();
        return sendError(res, 'Please enter quantity > 0 for at least one item', 400);
      }

      const prevRem = parseInt(bundle.remaining_qty) || 0;
      const nextBundleRem = minRemainingSets === Infinity ? prevRem : Math.max(0, minRemainingSets);

      await bundle.update({
        remaining_qty: nextBundleRem
      }, { transaction });

      await BookBundleLog.create({
        bundle_id: bundle.id,
        bundle_code: bundle.bundle_code,
        bundle_name: bundle.bundle_name,
        school_id: bundle.school_id,
        school_name: bundle.school_name,
        class_id: bundle.class_id,
        class_grade: bundle.class_grade,
        action_type: 'BUNDLE_PACKED',
        qty_change: nextBundleRem - prevRem,
        previous_qty: prevRem,
        new_qty: nextBundleRem,
        staff_name: staffName || null,
        performed_by: extractActorName(req),
        remarks: `Added specific items from ${stockSource}: ${addedSummary.join(', ')}`
      }, { transaction });

      await transaction.commit();
      return sendSuccess(
        res,
        bundle,
        `Added ${addedSummary.join(', ')} to "${bundle.bundle_name}". Ready sets: ${bundle.remaining_qty}`,
        200
      );
    }
    const bundleItems = bundleItemRows.map((it) => ({
      item_id: it.item_id,
      item_code: it.item_code,
      name: it.item_name,
      qty_per_bundle: it.qty_per_bundle,
      due_qty: 0
    }));

    await packBundleStock({
      school,
      bundleItems,
      bundleQty: addQty,
      stockSource,
      staffName,
      actor: extractActorName(req),
      bundleName: bundle.bundle_name,
      transaction
    });

    for (let idx = 0; idx < bundleItemRows.length; idx++) {
      const row = bundleItemRows[idx];
      const unitAdd = addQty * (parseInt(row.qty_per_bundle) || 1);
      const addedDue = parseInt(bundleItems[idx]?.due_qty) || 0;
      await row.update({
        prepared_qty: (parseInt(row.prepared_qty) || 0) + unitAdd,
        remaining_qty: (parseInt(row.remaining_qty) || 0) + unitAdd,
        due_qty: (parseInt(row.due_qty) || 0) + addedDue
      }, { transaction });
    }

    const prevRem = parseInt(bundle.remaining_qty) || 0;
    const nextRem = prevRem + addQty;

    await bundle.update({
      prepared_qty: (parseInt(bundle.prepared_qty) || 0) + addQty,
      remaining_qty: nextRem
    }, { transaction });

    await BookBundleLog.create({
      bundle_id: bundle.id,
      bundle_code: bundle.bundle_code,
      bundle_name: bundle.bundle_name,
      school_id: bundle.school_id,
      school_name: bundle.school_name,
      class_id: bundle.class_id,
      class_grade: bundle.class_grade,
      action_type: 'BUNDLE_PACKED',
      qty_change: addQty,
      previous_qty: prevRem,
      new_qty: nextRem,
      staff_name: staffName || null,
      performed_by: extractActorName(req),
      remarks: `Packed +${addQty} set(s) from ${stockSource}`
    }, { transaction });

    await transaction.commit();
    return sendSuccess(
      res,
      bundle,
      `Packed +${addQty} more bundle(s) of "${bundle.bundle_name}". Ready: ${bundle.remaining_qty}`,
      200
    );
  } catch (error) {
    await transaction.rollback();
    return sendError(res, error.message || 'Failed to pack bundles', 400, error.message);
  }
});

// Directly apply a BookBundle onto an enrolled student
router.post('/:id/apply-to-student', async (req, res) => {
  try {
    const bundle = await BookBundle.findByPk(req.params.id);
    if (!bundle) {
      return sendError(res, 'Book bundle not found', 404);
    }

    const parsedStudentPk = parseInt(req.body.student_id);
    if (isNaN(parsedStudentPk)) {
      return sendError(res, 'Valid student_id is required', 400);
    }

    const student = await Student.findByPk(parsedStudentPk);
    if (!student) {
      return sendError(res, 'Student not found', 404);
    }

    if (Number(student.school_id) !== Number(bundle.school_id) || Number(student.class_id) !== Number(bundle.class_id)) {
      return sendError(
        res,
        `Bundle "${bundle.bundle_name}" is for ${bundle.school_name} (${bundle.class_grade}), whereas student belongs to ${student.school_name} (${student.class_grade}).`,
        400
      );
    }

    const result = await applyBundleToStudentRecord({
      bundle,
      student,
      actorName: extractActorName(req),
      staffName: req.body.staff_name || null
    });

    return sendSuccess(
      res,
      result,
      `Applied "${bundle.bundle_name}" to ${student.student_name}! Bill Total: ₹${result.total_payment}`,
      200
    );
  } catch (error) {
    return sendError(res, 'Failed to apply bundle to student', 500, error.message);
  }
});

// Bulk apply a BookBundle to all unassigned students in the matching School + Class
router.post('/:id/apply-to-class', async (req, res) => {
  try {
    const bundle = await BookBundle.findByPk(req.params.id);
    if (!bundle) {
      return sendError(res, 'Book bundle not found', 404);
    }

    const students = await Student.findAll({
      where: {
        school_id: bundle.school_id,
        class_id: bundle.class_id
      },
      order: [['id', 'ASC']]
    });

    if (students.length === 0) {
      return sendError(
        res,
        `No students found in ${bundle.school_name} (${bundle.class_grade}).`,
        404
      );
    }

    const actorName = extractActorName(req);
    const staffName = req.body.staff_name || null;
    let appliedCount = 0;
    let skippedCount = 0;

    for (const student of students) {
      if (Number(student.bundle_id) === Number(bundle.id)) {
        skippedCount += 1;
        continue;
      }
      const freshBundle = await BookBundle.findByPk(bundle.id);
      await applyBundleToStudentRecord({
        bundle: freshBundle,
        student,
        actorName,
        staffName
      });
      appliedCount += 1;
    }

    return sendSuccess(
      res,
      {
        bundle_id: bundle.id,
        total_students: students.length,
        applied_count: appliedCount,
        skipped_count: skippedCount
      },
      appliedCount > 0
        ? `Bundle "${bundle.bundle_name}" assigned to ${appliedCount} student(s)${skippedCount > 0 ? ` (${skippedCount} already assigned)` : ''}!`
        : `All ${students.length} student(s) in ${bundle.class_grade} already have this bundle assigned.`,
      200
    );
  } catch (error) {
    return sendError(res, 'Failed to apply bundle to class students', 500, error.message);
  }
});

// Fetch chronological BookBundleLog audit history
router.get('/logs', async (req, res) => {
  try {
    const { school_id, bundle_id, action_type, start_date, end_date, search } = req.query;
    const andConditions = [];

    if (school_id && school_id !== 'ALL') {
      const parsedSid = parseInt(school_id);
      if (!isNaN(parsedSid)) andConditions.push({ school_id: parsedSid });
    }
    if (bundle_id) {
      const parsedBid = parseInt(bundle_id);
      if (!isNaN(parsedBid)) andConditions.push({ bundle_id: parsedBid });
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
          { bundle_code: { [Op.like]: q } },
          { bundle_name: { [Op.like]: q } },
          { school_name: { [Op.like]: q } },
          { student_name: { [Op.like]: q } },
          { student_id: { [Op.like]: q } },
          { staff_name: { [Op.like]: q } },
          { remarks: { [Op.like]: q } }
        ]
      });
    }

    const whereClause = andConditions.length > 0 ? { [Op.and]: andConditions } : {};
    const logs = await BookBundleLog.findAll({
      where: whereClause,
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
      limit: 500
    });

    const summary = logs.reduce((acc, l) => {
      if (l.action_type === 'BUNDLE_CREATED' || l.action_type === 'BUNDLE_PACKED') {
        acc.total_packed += Math.abs(l.qty_change);
      } else if (l.action_type === 'STUDENT_ISSUED') {
        acc.total_issued += Math.abs(l.qty_change);
      } else if (l.action_type === 'STUDENT_REVERTED') {
        acc.total_reverted += Math.abs(l.qty_change);
      }
      return acc;
    }, {
      logs_count: logs.length,
      total_packed: 0,
      total_issued: 0,
      total_reverted: 0
    });

    return sendSuccess(res, { summary, logs }, 'Bundle logs fetched successfully', 200);
  } catch (error) {
    return sendError(res, 'Failed to fetch bundle logs', 500, error.message);
  }
});

// Delete a bundle definition and return unissued packed stock back to Main Warehouse
router.delete('/:id', async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const bundle = await BookBundle.findByPk(req.params.id, { transaction });
    if (!bundle) {
      await transaction.rollback();
      return sendError(res, 'Book bundle not found', 404);
    }

    const name = bundle.bundle_name;
    const actor = extractActorName(req);
    const bundleItems = await BookBundleItem.findAll({
      where: { bundle_id: bundle.id },
      transaction
    });

    for (const bItem of bundleItems) {
      const rem = parseInt(bItem.remaining_qty) || 0;
      const due = parseInt(bItem.due_qty) || 0;
      const returnQty = Math.max(0, rem - due);
      if (returnQty <= 0) continue;

      const item = (bItem.item_id ? await Item.findByPk(bItem.item_id, { transaction }) : null)
        || await Item.findOne({ where: { item_code: bItem.item_code }, transaction });
      if (!item) continue;

      const prevStock = parseInt(item.stock_qty) || 0;
      const nextStock = prevStock + returnQty;
      await item.update({ stock_qty: nextStock }, { transaction });

      await ItemStockLog.create({
        item_id: item.id,
        item_code: item.item_code,
        item_name: item.name,
        action_type: 'STOCK_ADJUSTED',
        qty_change: returnQty,
        previous_stock: prevStock,
        new_stock: nextStock,
        performed_by: actor,
        remarks: `Bundle deleted (${name}) — returned ${returnQty} unissued unit(s) to warehouse`
      }, { transaction });
    }

    await BookBundleItem.destroy({ where: { bundle_id: bundle.id }, transaction });
    await BookBundleLog.destroy({ where: { bundle_id: bundle.id }, transaction });
    await Student.update(
      { bundle_id: null, bundle_code: null, bundle_name: null },
      { where: { bundle_id: bundle.id }, transaction }
    );
    await bundle.destroy({ transaction });

    await transaction.commit();
    return sendSuccess(res, null, `Bundle "${name}" deleted and unissued stock returned to warehouse`, 200);
  } catch (error) {
    await transaction.rollback();
    return sendError(res, 'Failed to delete book bundle', 500, error.message);
  }
});

router.applyBundleToStudentRecord = applyBundleToStudentRecord;
module.exports = router;
