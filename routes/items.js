const express = require('express');
const router = express.Router();
const multer = require('multer');
const XLSX = require('xlsx');
const { Op } = require('sequelize');
const {
  sequelize,
  Item,
  School,
  Student,
  StudentItem,
  ItemStockLog,
  BookBundleItem,
  ItemType,
  ClassGrade,
  Subject,
  AuthorPublisher,
  Curriculum
} = require('../models');
const { sendSuccess, sendError } = require('../utils/response');
const { extractActorName, recordStockLog } = require('../utils/inventoryStock');
const { resolveItemStatus } = require('../utils/studentItemsHelper');
const { invalidatePrefix } = require('../utils/cache');

// Memory storage for Excel file uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }
});

// Helper to normalize class input to numeric classId and string classGrade
function parseClassInfo(input) {
  if (!input) return { classId: 1, classGrade: 'Class 1' };
  const num = parseInt(input.toString().replace(/[^0-9]/g, '')) || 1;
  return {
    classId: num,
    classGrade: `Class ${num}`
  };
}

// Resolve optional school assignment from ID, code, or name
async function resolveSchool(schoolInput) {
  if (schoolInput === undefined || schoolInput === null) return null;
  const raw = schoolInput.toString().trim();
  if (!raw || raw.toUpperCase() === 'ALL' || raw.toUpperCase() === 'GLOBAL' || raw.toUpperCase() === 'NONE') {
    return null;
  }
  const numId = Number(raw);
  if (!isNaN(numId) && numId > 0) {
    const byId = await School.findByPk(numId);
    if (byId) return byId;
  }
  const byCode = await School.findOne({ where: { code: raw.toUpperCase() } });
  if (byCode) return byCode;
  const byName = await School.findOne({ where: { name: raw } });
  return byName || null;
}

// Normalize optional tax flag and percentage rate (0..100)
function parseTaxFields(isTaxableInput, taxRateInput) {
  const rawRate = taxRateInput !== undefined && taxRateInput !== null && String(taxRateInput).trim() !== ''
    ? parseFloat(String(taxRateInput).replace(/%/g, '').trim())
    : 0;
  const parsedRate = !isNaN(rawRate) && rawRate > 0 ? Math.min(100, rawRate) : 0;

  const explicitlyEnabled = isTaxableInput === true
    || String(isTaxableInput).trim().toLowerCase() === 'true'
    || String(isTaxableInput).trim().toLowerCase() === 'yes'
    || String(isTaxableInput).trim() === '1';

  const explicitlyDisabled = isTaxableInput === false
    || String(isTaxableInput).trim().toLowerCase() === 'false'
    || String(isTaxableInput).trim().toLowerCase() === 'no'
    || String(isTaxableInput).trim() === '0';

  if (explicitlyDisabled && isTaxableInput !== undefined) {
    return { is_taxable: false, tax_rate: 0 };
  }
  if (parsedRate > 0 || explicitlyEnabled) {
    return { is_taxable: parsedRate > 0, tax_rate: parsedRate };
  }
  return { is_taxable: false, tax_rate: 0 };
}

// Fetch inventory items with class, item_type, curriculum, school, date, and text filters
router.get('/', async (req, res) => {
  try {
    const { class_id, item_type, curriculum, school_id, start_date, end_date, search } = req.query;
    const andConditions = [];

    if (class_id !== undefined && class_id !== '') {
      const parsed = parseClassInfo(class_id);
      andConditions.push({
        [Op.or]: [
          { class_id: parsed.classId },
          { class_grade: parsed.classGrade }
        ]
      });
    }

    if (item_type && item_type.trim() !== '') {
      andConditions.push({ item_type: item_type.trim().toUpperCase() });
    }

    if (curriculum && curriculum.trim() !== '') {
      andConditions.push({ curriculum: curriculum.trim() });
    }

    if (school_id !== undefined && school_id !== '' && school_id !== 'ALL') {
      const cleanSchool = school_id.toString().trim().toUpperCase();
      if (cleanSchool === 'GLOBAL' || cleanSchool === 'NONE' || cleanSchool === '0') {
        andConditions.push({ school_id: null });
      } else {
        const parsedSchoolId = parseInt(school_id);
        if (!isNaN(parsedSchoolId)) {
          andConditions.push({ school_id: parsedSchoolId });
        }
      }
    }

    if (start_date && start_date.trim() !== '') {
      const start = new Date(`${start_date.trim()}T00:00:00.000`);
      if (!isNaN(start.getTime())) {
        andConditions.push({ createdAt: { [Op.gte]: start } });
      }
    }

    if (end_date && end_date.trim() !== '') {
      const end = new Date(`${end_date.trim()}T23:59:59.999`);
      if (!isNaN(end.getTime())) {
        andConditions.push({ createdAt: { [Op.lte]: end } });
      }
    }

    if (search && search.trim() !== '') {
      const q = `%${search.trim()}%`;
      andConditions.push({
        [Op.or]: [
          { item_code: { [Op.like]: q } },
          { name: { [Op.like]: q } },
          { subject: { [Op.like]: q } },
          { author_publisher: { [Op.like]: q } },
          { curriculum: { [Op.like]: q } },
          { school_name: { [Op.like]: q } }
        ]
      });
    }

    const whereClause = andConditions.length > 0 ? { [Op.and]: andConditions } : {};

    const [items, allStudents, allStudentItems] = await Promise.all([
      Item.findAll({
        where: whereClause,
        order: [['class_id', 'ASC'], ['item_type', 'ASC'], ['id', 'ASC']]
      }),
      Student.findAll({ attributes: ['id', 'due_amount', 'payment_status'], raw: true }),
      StudentItem.findAll({ attributes: ['student_pk', 'school_id', 'item_code', 'qty', 'status'], raw: true })
    ]);

    const studentPaymentDueMap = new Map();
    for (const st of allStudents) {
      studentPaymentDueMap.set(st.id, (parseFloat(st.due_amount) || 0) > 0 || st.payment_status !== 'PAID');
    }

    // Aggregate sold and due quantities from student_items SQL table
    const soldBySchoolCode = {};
    const soldByGlobalCode = {};
    const dueBySchoolCode = {};
    const dueByGlobalCode = {};
    const payDueBySchoolCode = {};
    const payDueByGlobalCode = {};

    for (const entry of allStudentItems) {
      const code = (entry.item_code || '').toString().trim().toUpperCase();
      if (!code) continue;
      const qty = Math.max(1, parseInt(entry.qty) || 1);
      const sKey = `${entry.school_id}::${code}`;
      const st = resolveItemStatus(entry);
      const hasPaymentDue = studentPaymentDueMap.get(entry.student_pk) || false;

      if (st === 'ISSUED') {
        soldBySchoolCode[sKey] = (soldBySchoolCode[sKey] || 0) + qty;
        soldByGlobalCode[code] = (soldByGlobalCode[code] || 0) + qty;
        if (hasPaymentDue) {
          payDueBySchoolCode[sKey] = (payDueBySchoolCode[sKey] || 0) + qty;
          payDueByGlobalCode[code] = (payDueByGlobalCode[code] || 0) + qty;
        }
      } else if (st === 'PENDING') {
        dueBySchoolCode[sKey] = (dueBySchoolCode[sKey] || 0) + qty;
        dueByGlobalCode[code] = (dueByGlobalCode[code] || 0) + qty;
      }
    }

    const enrichedItems = items.map((it) => {
      const json = it.toJSON();
      const code = (json.item_code || '').toUpperCase();
      const sKey = `${json.school_id}::${code}`;
      const soldQty = json.school_id ? (soldBySchoolCode[sKey] || 0) : (soldByGlobalCode[code] || 0);
      const dueQty = json.school_id ? (dueBySchoolCode[sKey] || 0) : (dueByGlobalCode[code] || 0);
      const paymentDueQty = json.school_id ? (payDueBySchoolCode[sKey] || 0) : (payDueByGlobalCode[code] || 0);
      const remainingQty = parseInt(json.stock_qty) || 0;
      return {
        ...json,
        sold_qty: soldQty,
        due_qty: dueQty,
        payment_due_qty: paymentDueQty,
        remaining_qty: remainingQty,
        total_qty: remainingQty + soldQty
      };
    });

    const totalStock = enrichedItems.reduce((acc, it) => acc + it.remaining_qty, 0);
    const totalSold = enrichedItems.reduce((acc, it) => acc + it.sold_qty, 0);
    const totalDue = enrichedItems.reduce((acc, it) => acc + it.due_qty, 0);
    const totalValuation = enrichedItems.reduce((acc, it) => acc + (it.remaining_qty * (parseFloat(it.price) || 0)), 0);

    return sendSuccess(res, enrichedItems, 'Inventory items fetched successfully', 200, {
      total: enrichedItems.length,
      total_stock_units: totalStock,
      total_sold_units: totalSold,
      total_due_units: totalDue,
      total_units: totalStock + totalSold,
      total_inventory_valuation: totalValuation
    });
  } catch (error) {
    return sendError(res, 'Failed to fetch items', 500, error.message);
  }
});

// Download standardized Excel upload template (Main Warehouse items only, no school column)
router.get('/template', (req, res) => {
  try {
    const templateData = [
      // Class 1: 6 Books + 4 Optional Items
      { "Item-Code": "BK-C1-01", "Item-Name": "Marigold (English)", "Short-Name": "C1 English", "Item-Type": "BOOK", "Class": 1, "Subject": "English", "Publisher": "NCERT", "Board-Types": "CBSE", "Price": 65, "Tax-%": 0, "Stock-Qty": 100 },
      { "Item-Code": "BK-C1-02", "Item-Name": "Rimjhim (Hindi)", "Short-Name": "C1 Hindi", "Item-Type": "BOOK", "Class": 1, "Subject": "Hindi", "Publisher": "NCERT", "Board-Types": "CBSE", "Price": 65, "Tax-%": 0, "Stock-Qty": 100 },
      { "Item-Code": "BK-C1-03", "Item-Name": "Math-Magic (Mathematics)", "Short-Name": "C1 Maths", "Item-Type": "BOOK", "Class": 1, "Subject": "Mathematics", "Publisher": "NCERT", "Board-Types": "CBSE", "Price": 70, "Tax-%": 0, "Stock-Qty": 100 },
      { "Item-Code": "BK-C1-04", "Item-Name": "Looking Around (EVS)", "Short-Name": "C1 EVS", "Item-Type": "BOOK", "Class": 1, "Subject": "EVS", "Publisher": "NCERT", "Board-Types": "CBSE", "Price": 75, "Tax-%": 0, "Stock-Qty": 100 },
      { "Item-Code": "BK-C1-05", "Item-Name": "Basic English Grammar", "Short-Name": "C1 Grammar", "Item-Type": "BOOK", "Class": 1, "Subject": "English", "Publisher": "SCERT", "Board-Types": "CBSE", "Price": 85, "Tax-%": 0, "Stock-Qty": 100 },
      { "Item-Code": "BK-C1-06", "Item-Name": "General Knowledge Explorer", "Short-Name": "C1 GK", "Item-Type": "BOOK", "Class": 1, "Subject": "General Knowledge", "Publisher": "SCERT", "Board-Types": "CBSE", "Price": 80, "Tax-%": 0, "Stock-Qty": 100 },
      { "Item-Code": "OPT-C1-01", "Item-Name": "4-Line English Notebook (120 Pgs)", "Short-Name": "C1 4-Line Copy", "Item-Type": "COPY", "Class": 1, "Subject": "", "Publisher": "SCERT", "Board-Types": "CBSE", "Price": 45, "Tax-%": 12, "Stock-Qty": 200 },
      { "Item-Code": "OPT-C1-02", "Item-Name": "Square Box Maths Notebook (120 Pgs)", "Short-Name": "C1 Box Copy", "Item-Type": "COPY", "Class": 1, "Subject": "", "Publisher": "SCERT", "Board-Types": "CBSE", "Price": 45, "Tax-%": 12, "Stock-Qty": 200 },
      { "Item-Code": "OPT-C1-03", "Item-Name": "Tri-Grip Blue Ball Pen Pack", "Short-Name": "C1 Pen Pack", "Item-Type": "PEN", "Class": 1, "Subject": "", "Publisher": "SCERT", "Board-Types": "CBSE", "Price": 60, "Tax-%": 18, "Stock-Qty": 150 },
      { "Item-Code": "OPT-C1-04", "Item-Name": "Pencil Eraser Sharpener Kit", "Short-Name": "C1 Stationery", "Item-Type": "STATIONERY", "Class": 1, "Subject": "", "Publisher": "SCERT", "Board-Types": "CBSE", "Price": 50, "Tax-%": 18, "Stock-Qty": 150 },

      // Class 2: 6 Books + 4 Optional Items
      { "Item-Code": "BK-C2-01", "Item-Name": "Marigold Book 2 (English)", "Short-Name": "C2 English", "Item-Type": "BOOK", "Class": 2, "Subject": "English", "Publisher": "NCERT", "Board-Types": "CBSE", "Price": 70, "Tax-%": 0, "Stock-Qty": 100 },
      { "Item-Code": "BK-C2-02", "Item-Name": "Rimjhim Bhag 2 (Hindi)", "Short-Name": "C2 Hindi", "Item-Type": "BOOK", "Class": 2, "Subject": "Hindi", "Publisher": "NCERT", "Board-Types": "CBSE", "Price": 70, "Tax-%": 0, "Stock-Qty": 100 },
      { "Item-Code": "BK-C2-03", "Item-Name": "Math-Magic Book 2 (Mathematics)", "Short-Name": "C2 Maths", "Item-Type": "BOOK", "Class": 2, "Subject": "Mathematics", "Publisher": "NCERT", "Board-Types": "CBSE", "Price": 75, "Tax-%": 0, "Stock-Qty": 100 },
      { "Item-Code": "BK-C2-04", "Item-Name": "Our Surroundings Book 2 (EVS)", "Short-Name": "C2 EVS", "Item-Type": "BOOK", "Class": 2, "Subject": "EVS", "Publisher": "NCERT", "Board-Types": "CBSE", "Price": 80, "Tax-%": 0, "Stock-Qty": 100 },
      { "Item-Code": "BK-C2-05", "Item-Name": "English Grammar & Composition 2", "Short-Name": "C2 Grammar", "Item-Type": "BOOK", "Class": 2, "Subject": "English", "Publisher": "SCERT", "Board-Types": "CBSE", "Price": 90, "Tax-%": 0, "Stock-Qty": 100 },
      { "Item-Code": "BK-C2-06", "Item-Name": "Computer & GK Basics 2", "Short-Name": "C2 GK/Comp", "Item-Type": "BOOK", "Class": 2, "Subject": "Computer", "Publisher": "SCERT", "Board-Types": "CBSE", "Price": 95, "Tax-%": 0, "Stock-Qty": 100 },
      { "Item-Code": "OPT-C2-01", "Item-Name": "Single-Line Notebook (160 Pgs)", "Short-Name": "C2 Single Copy", "Item-Type": "COPY", "Class": 2, "Subject": "", "Publisher": "SCERT", "Board-Types": "CBSE", "Price": 50, "Tax-%": 12, "Stock-Qty": 200 },
      { "Item-Code": "OPT-C2-02", "Item-Name": "Hindi 2-Line Notebook (160 Pgs)", "Short-Name": "C2 Hindi Copy", "Item-Type": "COPY", "Class": 2, "Subject": "", "Publisher": "SCERT", "Board-Types": "CBSE", "Price": 50, "Tax-%": 12, "Stock-Qty": 200 },
      { "Item-Code": "OPT-C2-03", "Item-Name": "Smooth Gel Pen Pack (5 Pcs)", "Short-Name": "C2 Pen Pack", "Item-Type": "PEN", "Class": 2, "Subject": "", "Publisher": "SCERT", "Board-Types": "CBSE", "Price": 70, "Tax-%": 18, "Stock-Qty": 150 },
      { "Item-Code": "OPT-C2-04", "Item-Name": "Drawing Book & Crayons Set", "Short-Name": "C2 Drawing Kit", "Item-Type": "STATIONERY", "Class": 2, "Subject": "", "Publisher": "SCERT", "Board-Types": "CBSE", "Price": 85, "Tax-%": 18, "Stock-Qty": 150 }
    ];

    const ws = XLSX.utils.json_to_sheet(templateData);
    ws['!cols'] = [
      { wch: 14 },
      { wch: 34 },
      { wch: 18 },
      { wch: 12 },
      { wch: 10 },
      { wch: 16 },
      { wch: 18 },
      { wch: 14 },
      { wch: 10 },
      { wch: 10 },
      { wch: 12 }
    ];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Stock Excel Template");

    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Disposition', 'attachment; filename="stock_excel_template.xlsx"');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    return res.send(buffer);
  } catch (error) {
    return sendError(res, 'Failed to generate template', 500, error.message);
  }
});

// Fetch stock addition/movement history for a single inventory item
router.get('/:id/history', async (req, res) => {
  try {
    const item = await Item.findByPk(req.params.id);
    if (!item) {
      return sendError(res, 'Item not found', 404);
    }

    const logs = await ItemStockLog.findAll({
      where: { item_id: item.id },
      order: [['createdAt', 'DESC'], ['id', 'DESC']]
    });

    const totalAdded = logs.reduce((acc, l) => acc + (l.qty_change > 0 ? l.qty_change : 0), 0);
    const totalDeducted = logs.reduce((acc, l) => acc + (l.qty_change < 0 ? Math.abs(l.qty_change) : 0), 0);

    return sendSuccess(res, {
      item,
      summary: {
        total_added: totalAdded,
        total_deducted: totalDeducted,
        entries_count: logs.length
      },
      logs
    }, 'Item stock history fetched successfully', 200);
  } catch (error) {
    return sendError(res, 'Failed to fetch item stock history', 500, error.message);
  }
});

// Add additional stock units to an existing item and record history
router.post('/:id/add-stock', async (req, res) => {
  try {
    const item = await Item.findByPk(req.params.id);
    if (!item) {
      return sendError(res, 'Item not found', 404);
    }

    const addQty = parseInt(req.body.add_qty);
    if (isNaN(addQty) || addQty <= 0) {
      return sendError(res, 'Please enter a valid positive stock quantity to add', 400);
    }

    const previousStock = parseInt(item.stock_qty) || 0;
    const newStock = previousStock + addQty;
    const remarks = req.body.remarks ? req.body.remarks.toString().trim() : `Added +${addQty} units`;

    await item.update({ stock_qty: newStock });

    const logEntry = await recordStockLog({
      item,
      actionType: 'STOCK_ADDED',
      qtyChange: addQty,
      previousStock,
      newStock,
      performedBy: extractActorName(req),
      remarks
    });

    return sendSuccess(res, { item, log: logEntry }, `Added +${addQty} units to "${item.name}". New Stock: ${newStock}`, 200);
  } catch (error) {
    return sendError(res, 'Failed to add stock', 500, error.message);
  }
});

// Fetch single inventory item by ID
router.get('/:id', async (req, res) => {
  try {
    const item = await Item.findByPk(req.params.id);
    if (!item) {
      return sendError(res, 'Item not found', 404);
    }
    return sendSuccess(res, item, 'Item details fetched successfully', 200);
  } catch (error) {
    return sendError(res, 'Failed to fetch item details', 500, error.message);
  }
});

// Add new inventory item (Book, Copy, Pen or Kit)
router.post('/', async (req, res) => {
  try {
    const {
      item_code,
      name,
      short_name,
      title,
      item_type,
      class_id,
      class_grade,
      subject,
      curriculum,
      author_publisher,
      price,
      is_taxable,
      tax_rate,
      gst_rate,
      stock_qty,
      status,
      school_id
    } = req.body;

    const actualCode = (item_code || '').trim().toUpperCase();
    const actualName = (name || title || '').trim();

    if (!actualCode || !actualName) {
      return sendError(res, 'item_code and name (item title) are required', 400);
    }

    const classInfo = parseClassInfo(class_id || class_grade);

    // Check duplicate item code
    const existing = await Item.findOne({ where: { item_code: actualCode } });
    if (existing) {
      return sendError(res, `Item with code "${actualCode}" already exists (${existing.name})`, 409);
    }

    const targetSchool = await resolveSchool(school_id);
    const taxFields = parseTaxFields(is_taxable, tax_rate !== undefined ? tax_rate : gst_rate);

    const newItem = await Item.create({
      item_code: actualCode,
      name: actualName,
      short_name: short_name ? short_name.trim() : null,
      item_type: item_type ? item_type.trim().toUpperCase() : 'BOOK',
      class_id: classInfo.classId,
      class_grade: classInfo.classGrade,
      subject: subject ? subject.trim() : null,
      curriculum: curriculum ? curriculum.trim() : 'NCERT',
      author_publisher: author_publisher ? author_publisher.trim() : null,
      price: parseFloat(price) >= 0 ? parseFloat(price) : 0,
      is_taxable: taxFields.is_taxable,
      tax_rate: taxFields.tax_rate,
      stock_qty: parseInt(stock_qty) >= 0 ? parseInt(stock_qty) : 0,
      status: status ? status.trim().toUpperCase() : 'ACTIVE',
      school_id: targetSchool ? targetSchool.id : null,
      school_name: targetSchool ? targetSchool.name : null
    });

    await recordStockLog({
      item: newItem,
      actionType: 'NEW_ITEM',
      qtyChange: newItem.stock_qty,
      previousStock: 0,
      newStock: newItem.stock_qty,
      performedBy: extractActorName(req),
      remarks: req.body.remarks || 'New book/item created with opening stock'
    });

    return sendSuccess(res, newItem, `${newItem.item_type} "${newItem.name}" added successfully to inventory`, 201);
  } catch (error) {
    return sendError(res, 'Failed to add item', 500, error.message);
  }
});

// Update inventory item details or stock
router.put('/:id', async (req, res) => {
  try {
    const item = await Item.findByPk(req.params.id);
    if (!item) {
      return sendError(res, 'Item not found', 404);
    }

    const {
      item_code,
      name,
      short_name,
      item_type,
      class_id,
      class_grade,
      subject,
      curriculum,
      author_publisher,
      price,
      is_taxable,
      tax_rate,
      gst_rate,
      stock_qty,
      status,
      school_id
    } = req.body;

    // Check duplicate code if changed
    if (item_code && item_code.trim().toUpperCase() !== item.item_code) {
      const codeCheck = await Item.findOne({ where: { item_code: item_code.trim().toUpperCase() } });
      if (codeCheck) {
        return sendError(res, `Item code "${item_code}" is already in use`, 409);
      }
    }

    const classInfo = (class_id || class_grade) ? parseClassInfo(class_id || class_grade) : null;

    let nextSchoolId = item.school_id;
    let nextSchoolName = item.school_name;
    if (school_id !== undefined) {
      const resolvedSchool = await resolveSchool(school_id);
      nextSchoolId = resolvedSchool ? resolvedSchool.id : null;
      nextSchoolName = resolvedSchool ? resolvedSchool.name : null;
    }

    const previousStock = parseInt(item.stock_qty) || 0;
    const hasTaxUpdate = is_taxable !== undefined || tax_rate !== undefined || gst_rate !== undefined;
    const nextTaxFields = hasTaxUpdate
      ? parseTaxFields(
          is_taxable !== undefined ? is_taxable : item.is_taxable,
          tax_rate !== undefined ? tax_rate : (gst_rate !== undefined ? gst_rate : item.tax_rate)
        )
      : { is_taxable: Boolean(item.is_taxable), tax_rate: parseFloat(item.tax_rate) || 0 };

    await item.update({
      item_code: item_code ? item_code.trim().toUpperCase() : item.item_code,
      name: name ? name.trim() : item.name,
      short_name: short_name !== undefined ? (short_name ? short_name.trim() : null) : item.short_name,
      item_type: item_type ? item_type.trim().toUpperCase() : item.item_type,
      class_id: classInfo ? classInfo.classId : item.class_id,
      class_grade: classInfo ? classInfo.classGrade : item.class_grade,
      subject: subject !== undefined ? (subject ? subject.trim() : null) : item.subject,
      curriculum: curriculum !== undefined ? (curriculum ? curriculum.trim() : null) : item.curriculum,
      author_publisher: author_publisher !== undefined ? (author_publisher ? author_publisher.trim() : null) : item.author_publisher,
      price: price !== undefined ? parseFloat(price) : item.price,
      is_taxable: nextTaxFields.is_taxable,
      tax_rate: nextTaxFields.tax_rate,
      stock_qty: stock_qty !== undefined ? parseInt(stock_qty) : item.stock_qty,
      status: status ? status.trim().toUpperCase() : item.status,
      school_id: nextSchoolId,
      school_name: nextSchoolName
    });

    if (short_name !== undefined) {
      await Promise.all([
        BookBundleItem.update({ short_name: item.short_name }, { where: { item_code: item.item_code } }),
        StudentItem.update({ short_name: item.short_name }, { where: { item_code: item.item_code } })
      ]);
    }

    const updatedStock = parseInt(item.stock_qty) || 0;
    const stockDiff = updatedStock - previousStock;
    if (stockDiff !== 0) {
      await recordStockLog({
        item,
        actionType: stockDiff > 0 ? 'STOCK_ADDED' : 'STOCK_ADJUSTED',
        qtyChange: stockDiff,
        previousStock,
        newStock: updatedStock,
        performedBy: extractActorName(req),
        remarks: req.body.remarks || 'Updated via item edit'
      });
    }

    return sendSuccess(res, item, `Item "${item.name}" updated successfully`, 200);
  } catch (error) {
    return sendError(res, 'Failed to update item', 500, error.message);
  }
});

// Delete inventory item by ID (blocked if included in any BookBundle)
router.delete('/:id', async (req, res) => {
  try {
    const item = await Item.findByPk(req.params.id);
    if (!item) {
      return sendError(res, 'Item not found', 404);
    }

    const bundleUsageCount = await BookBundleItem.count({
      where: {
        [Op.or]: [
          { item_id: item.id },
          { item_code: item.item_code }
        ]
      }
    });
    if (bundleUsageCount > 0) {
      return sendError(
        res,
        `DELETION BLOCKED: Cannot delete "${item.name}" (${item.item_code}) because it is included in ${bundleUsageCount} Book Bundle(s). Please delete those bundle(s) in Manage School > Bundles first.`,
        409,
        `Used in ${bundleUsageCount} book bundle(s)`
      );
    }

    const itemName = item.name;
    await ItemStockLog.destroy({ where: { item_id: item.id } });
    await item.destroy();

    return sendSuccess(res, null, `Item "${itemName}" deleted successfully`, 200);
  } catch (error) {
    return sendError(res, 'Failed to delete item', 500, error.message);
  }
});

// Bulk upload and synchronize inventory items from Excel spreadsheet
router.post('/upload-excel', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return sendError(res, 'Please attach an Excel file with field name "file"', 400);
    }

    const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    const rawRows = XLSX.utils.sheet_to_json(worksheet, { defval: '' });

    if (!rawRows || rawRows.length === 0) {
      return sendError(res, 'The uploaded Excel sheet is empty', 400);
    }

    const [itemTypes, classes, subjects, publishers, curriculums] = await Promise.all([
      ItemType.findAll({ order: [['id', 'ASC']] }),
      ClassGrade.findAll({ order: [['id', 'ASC']] }),
      Subject.findAll({ order: [['name', 'ASC']] }),
      AuthorPublisher.findAll({ order: [['name', 'ASC']] }),
      Curriculum.findAll({ order: [['id', 'ASC']] })
    ]);

    const itemTypeMap = new Map();
    itemTypes.forEach((t) => itemTypeMap.set(t.name.trim().toLowerCase(), t));

    const subjectMap = new Map();
    subjects.forEach((s) => {
      subjectMap.set(s.name.trim().toLowerCase(), s);
      if (s.code) subjectMap.set(s.code.trim().toLowerCase(), s);
    });

    const publisherMap = new Map();
    publishers.forEach((p) => publisherMap.set(p.name.trim().toLowerCase(), p));

    const curriculumMap = new Map();
    curriculums.forEach((c) => curriculumMap.set(c.name.trim().toLowerCase(), c));

    const findMatchingClass = (rawVal) => {
      if (rawVal === undefined || rawVal === null) return null;
      const str = rawVal.toString().trim();
      if (!str) return null;
      const lower = str.toLowerCase();

      const byName = classes.find((c) => c.name.trim().toLowerCase() === lower);
      if (byName) return byName;

      const numericOnly = /^\d+$/.test(str) ? parseInt(str, 10) : null;
      if (numericOnly !== null) {
        return classes.find((c) => c.class_number === numericOnly || c.id === numericOnly) || null;
      }

      const classMatch = lower.match(/^class\s*[-:]?\s*(\d+)$/);
      if (classMatch) {
        const num = parseInt(classMatch[1], 10);
        return classes.find((c) => c.class_number === num || c.id === num) || null;
      }

      return null;
    };

    const errors = [];
    const preparedRows = [];
    const seenCodes = new Map();
    let totalNonEmptyRows = 0;
    let autoCreatedMastersCount = 0;

    for (let index = 0; index < rawRows.length; index++) {
      const row = rawRows[index];
      const rowNumber = index + 2;
      const norm = {};
      Object.entries(row).forEach(([k, v]) => {
        if (k !== undefined && k !== null) {
          norm[k.toString().trim().toLowerCase().replace(/[\s_/\-]+/g, '')] = v;
        }
      });

      const code = (norm.itemcode || norm.bookcode || row['Item-Code'] || row['Item Code'] || row['Book Code'] || '').toString().trim().toUpperCase();
      const name = (norm.itemname || norm.booktitle || norm.name || norm.title || row['Item-Name'] || row['Item Name'] || '').toString().trim();
      const shortName = (norm.shortname || norm.nickname || norm.billname || row['Short-Name'] || row['Short Name'] || row['Nick Name'] || '').toString().trim();
      const rawType = (norm.itemtype || norm.type || row['Item-Type'] || row['Item Type'] || '').toString().trim();
      const rawClass = norm.classid ?? norm.class ?? norm.grade ?? row['Class'] ?? row['Class ID'] ?? '';
      const rawSubject = (norm.subject || row['Subject'] || '').toString().trim();
      const rawCurriculum = (norm.curriculum || row['Curriculum'] || '').toString().trim();
      const rawBoardType = (norm.boardtypes || norm.boardtype || norm.board || row['Board-Types'] || '').toString().trim();
      const rawAuthorPub = (norm.authorpublisher || norm.author || norm.publisher || row['Publisher'] || row['Author / Publisher'] || '').toString().trim();
      const rawPrice = norm.price ?? row['Price'] ?? '';
      const rawTaxRate = norm.taxrate ?? norm.gstrate ?? norm.gst ?? norm.tax ?? row['Tax-%'] ?? row['Tax Rate (%)'] ?? row['Tax Rate'] ?? row['GST'] ?? '';
      const rawStock = norm.stockqty ?? norm.stock ?? row['Stock-Qty'] ?? row['Stock Qty'] ?? '';

      const isBlankRow = !code && !name && !rawType && String(rawClass).trim() === '' && !rawSubject && !rawAuthorPub && String(rawPrice).trim() === '' && String(rawStock).trim() === '';
      if (isBlankRow) continue;

      totalNonEmptyRows += 1;
      const rowErrors = [];

      const pushErr = (field, value, reason) => {
        rowErrors.push({
          row_number: rowNumber,
          item_code: code || '(missing)',
          item_name: name || '(missing)',
          field,
          value: value === undefined || value === null || String(value).trim() === '' ? '(empty)' : String(value).trim(),
          reason
        });
      };

      if (!code) {
        pushErr('Item Code', '', 'Item Code is required');
      } else if (seenCodes.has(code)) {
        pushErr('Item Code', code, `Duplicate Item Code in Excel (already used at row ${seenCodes.get(code)})`);
      } else {
        seenCodes.set(code, rowNumber);
      }

      if (!name) {
        pushErr('Item Name', '', 'Item Name is required');
      }

      // 1. Resolve Item Type (case-insensitive; auto-create in Master if missing)
      let matchedType = null;
      if (!rawType) {
        pushErr('Item Type', '', 'Item Type is required');
      } else {
        const typeKey = rawType.trim().toLowerCase();
        matchedType = itemTypeMap.get(typeKey) || null;
        if (!matchedType) {
          matchedType = await ItemType.create({
            name: rawType.trim().toUpperCase(),
            description: 'Auto-created via Excel upload'
          });
          itemTypeMap.set(typeKey, matchedType);
          autoCreatedMastersCount += 1;
        }
      }

      // 2. Resolve Class ID (case-insensitive; auto-create in Master if missing)
      let matchedClass = null;
      if (rawClass === undefined || rawClass === null || String(rawClass).trim() === '') {
        pushErr('Class ID', '', 'Class ID is required');
      } else {
        matchedClass = findMatchingClass(rawClass);
        if (!matchedClass) {
          const classInfo = parseClassInfo(rawClass);
          matchedClass = await ClassGrade.create({
            name: classInfo.classGrade,
            class_number: classInfo.classId
          });
          classes.push(matchedClass);
          autoCreatedMastersCount += 1;
        }
      }

      // 3. Resolve Subject (case-insensitive; auto-create in Master if missing)
      let resolvedSubject = null;
      if (rawSubject) {
        const subjKey = rawSubject.trim().toLowerCase();
        let matchedSubject = subjectMap.get(subjKey) || null;
        if (!matchedSubject) {
          matchedSubject = await Subject.create({
            name: rawSubject.trim(),
            code: rawSubject.trim().slice(0, 4).toUpperCase()
          });
          subjectMap.set(subjKey, matchedSubject);
          autoCreatedMastersCount += 1;
        }
        resolvedSubject = matchedSubject.name;
      }

      // 4. Resolve Author / Publisher (case-insensitive; auto-create in Master if missing)
      let resolvedAuthorPub = null;
      if (rawAuthorPub) {
        const pubKey = rawAuthorPub.trim().toLowerCase();
        let matchedPub = publisherMap.get(pubKey) || null;
        if (!matchedPub) {
          matchedPub = await AuthorPublisher.create({
            name: rawAuthorPub.trim(),
            type: 'PUBLISHER'
          });
          publisherMap.set(pubKey, matchedPub);
          autoCreatedMastersCount += 1;
        }
        resolvedAuthorPub = matchedPub.name;
      }

      // 5. Optional Curriculum / Board-Types (case-insensitive; auto-create in Master if missing)
      let resolvedCurriculum = curriculums[0]?.name || 'NCERT';
      if (rawCurriculum) {
        const currKey = rawCurriculum.trim().toLowerCase();
        let matchedCurr = curriculumMap.get(currKey) || null;
        if (!matchedCurr) {
          matchedCurr = await Curriculum.create({
            name: rawCurriculum.trim().toUpperCase()
          });
          curriculumMap.set(currKey, matchedCurr);
          autoCreatedMastersCount += 1;
        }
        resolvedCurriculum = matchedCurr.name;
      } else if (rawBoardType) {
        const matchedCurr = curriculumMap.get(rawBoardType.trim().toLowerCase()) || null;
        resolvedCurriculum = matchedCurr ? matchedCurr.name : rawBoardType.trim();
      }

      const parsedPrice = String(rawPrice).trim() === '' ? 0 : Number(rawPrice);
      if (isNaN(parsedPrice) || parsedPrice < 0) {
        pushErr('Price', String(rawPrice), 'Price must be a valid non-negative number');
      }

      const rawTaxStr = String(rawTaxRate).replace(/%/g, '').trim();
      let parsedTaxRate = 0;
      if (rawTaxStr !== '' && rawTaxStr.toUpperCase() !== 'NO' && rawTaxStr.toUpperCase() !== 'NONE') {
        parsedTaxRate = Number(rawTaxStr);
        if (isNaN(parsedTaxRate) || parsedTaxRate < 0 || parsedTaxRate > 100) {
          pushErr('Tax Rate (%)', String(rawTaxRate), 'Tax Rate (%) must be between 0 and 100 (or leave blank for no tax)');
        }
      }

      const parsedStock = String(rawStock).trim() === '' ? 0 : parseInt(rawStock, 10);
      if (isNaN(parsedStock) || parsedStock < 0) {
        pushErr('Stock Qty', String(rawStock), 'Stock Qty must be a valid non-negative integer');
      }

      if (rowErrors.length > 0) {
        errors.push(...rowErrors);
      } else {
        preparedRows.push({
          code,
          name,
          short_name: shortName || null,
          item_type: matchedType.name,
          class_id: matchedClass.id,
          class_grade: matchedClass.name,
          subject: resolvedSubject,
          curriculum: resolvedCurriculum,
          author_publisher: resolvedAuthorPub,
          price: parsedPrice,
          is_taxable: parsedTaxRate > 0,
          tax_rate: parsedTaxRate > 0 ? parsedTaxRate : 0,
          stock_qty: parsedStock
        });
      }
    }

    if (autoCreatedMastersCount > 0) {
      invalidatePrefix('masters');
    }

    if (totalNonEmptyRows === 0) {
      return sendError(res, 'The uploaded Excel sheet has no data rows', 400);
    }

    const MAX_EXCEL_ROWS = 500;
    if (totalNonEmptyRows > MAX_EXCEL_ROWS) {
      return sendError(
        res,
        `Excel upload blocked: Maximum ${MAX_EXCEL_ROWS} rows allowed per upload (this sheet has ${totalNonEmptyRows} rows). Please split the sheet into batches of ${MAX_EXCEL_ROWS} rows and try again.`,
        400,
        `Row limit exceeded (${totalNonEmptyRows} > ${MAX_EXCEL_ROWS})`,
        {
          uploaded: false,
          total_rows: totalNonEmptyRows,
          max_rows: MAX_EXCEL_ROWS,
          valid_count: 0,
          error_count: 1,
          errors: [
            {
              row_number: MAX_EXCEL_ROWS + 1,
              item_code: 'LIMIT',
              item_name: 'Batch Row Limit',
              field: 'Sheet Rows',
              value: `${totalNonEmptyRows} rows`,
              reason: `Maximum ${MAX_EXCEL_ROWS} rows allowed per Excel upload`
            }
          ]
        }
      );
    }

    if (errors.length > 0) {
      const detailLines = errors
        .slice(0, 8)
        .map((e) => `Row #${e.row_number} (${e.item_code}) -> ${e.field}: "${e.value}" (${e.reason})`);
      const extraNote = errors.length > 8 ? `\n...and ${errors.length - 8} more error(s)` : '';
      const detailedMessage = `Excel upload blocked (${errors.length} error(s) found, 0 saved):\n${detailLines.join('\n')}${extraNote}`;

      return sendError(
        res,
        detailedMessage,
        400,
        'Master data mismatch found in Excel sheet',
        {
          uploaded: false,
          total_rows: totalNonEmptyRows,
          valid_count: preparedRows.length,
          error_count: errors.length,
          errors,
          masters_reference: {
            item_types: itemTypes.map((t) => t.name),
            classes: classes.map((c) => `${c.name} (ID: ${c.class_number ?? c.id})`),
            subjects: subjects.map((s) => s.name),
            authors_publishers: publishers.map((p) => p.name)
          }
        }
      );
    }

    const actorName = extractActorName(req);
    let inserted = 0;
    let updated = 0;

    await sequelize.transaction(async (transaction) => {
      for (const itemRow of preparedRows) {
        const existing = await Item.findOne({ where: { item_code: itemRow.code }, transaction });
        if (existing) {
          const prevStock = parseInt(existing.stock_qty) || 0;
          await existing.update({
            name: itemRow.name,
            short_name: itemRow.short_name !== null ? itemRow.short_name : existing.short_name,
            item_type: itemRow.item_type,
            class_id: itemRow.class_id,
            class_grade: itemRow.class_grade,
            subject: itemRow.subject !== null ? itemRow.subject : existing.subject,
            curriculum: itemRow.curriculum || existing.curriculum || 'NCERT',
            author_publisher: itemRow.author_publisher !== null ? itemRow.author_publisher : existing.author_publisher,
            price: itemRow.price,
            is_taxable: itemRow.is_taxable,
            tax_rate: itemRow.tax_rate,
            stock_qty: itemRow.stock_qty
          }, { transaction });
          if (itemRow.stock_qty !== prevStock) {
            await ItemStockLog.create({
              item_id: existing.id,
              item_code: existing.item_code,
              item_name: existing.name,
              action_type: 'EXCEL_UPLOAD',
              qty_change: itemRow.stock_qty - prevStock,
              previous_stock: prevStock,
              new_stock: itemRow.stock_qty,
              performed_by: actorName,
              remarks: 'Stock updated via Excel bulk upload'
            }, { transaction });
          }
          updated++;
        } else {
          const createdItem = await Item.create({
            item_code: itemRow.code,
            name: itemRow.name,
            short_name: itemRow.short_name,
            item_type: itemRow.item_type,
            class_id: itemRow.class_id,
            class_grade: itemRow.class_grade,
            subject: itemRow.subject,
            curriculum: itemRow.curriculum || 'NCERT',
            author_publisher: itemRow.author_publisher,
            price: itemRow.price,
            is_taxable: itemRow.is_taxable,
            tax_rate: itemRow.tax_rate,
            stock_qty: itemRow.stock_qty,
            school_id: null,
            school_name: null
          }, { transaction });
          await ItemStockLog.create({
            item_id: createdItem.id,
            item_code: createdItem.item_code,
            item_name: createdItem.name,
            action_type: 'EXCEL_UPLOAD',
            qty_change: itemRow.stock_qty,
            previous_stock: 0,
            new_stock: itemRow.stock_qty,
            performed_by: actorName,
            remarks: 'Item added via Excel bulk upload'
          }, { transaction });
          inserted++;
        }
      }
    });

    return sendSuccess(res, {
      uploaded: true,
      total_rows: totalNonEmptyRows,
      valid_count: preparedRows.length,
      inserted_count: inserted,
      updated_count: updated,
      errors: []
    }, `Items Excel processed: ${inserted} added, ${updated} updated.`, 200);
  } catch (error) {
    return sendError(res, 'Failed to process Excel file', 500, error.message);
  }
});

module.exports = router;
