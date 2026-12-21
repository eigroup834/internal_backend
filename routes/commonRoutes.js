const requireLevel = require('../middleware/requireLevel');
const express = require('express');
const router = express.Router();
const commonController = require('../controllers/commonController');
const authenticateToken = require('../middleware/auth');

router.get('/countries', commonController.getCountries);
router.get('/states', commonController.getStates);
router.get('/cities', commonController.getCities);
router.get('/editor', authenticateToken, commonController.getEditors);
router.get('/categories', authenticateToken, commonController.getCategories);

router.get('/stats', authenticateToken, commonController.getStats);        
router.get('/activity', authenticateToken, commonController.getActivity);
router.post('/export', authenticateToken, commonController.exportData);

router.get('/events', authenticateToken, commonController.getEvents);
router.get('/eventAttendee', authenticateToken, commonController.getEventsAttendee);
router.put('/events/:id', authenticateToken, commonController.updateEventAttendee);

router.get('/eventsSearch', authenticateToken, commonController.getEventsWithSearch);
router.post('/addevent', authenticateToken, commonController.addEvent);
router.delete('/events/:id', authenticateToken, commonController.deleteEvent);
router.get('/events/:eventCode/records', authenticateToken, commonController.getEventRecords);

router.get('/tags', authenticateToken, commonController.getTags);
router.post('/addtags', authenticateToken, commonController.addTags);
router.put('/tags/:tagCode', authenticateToken, commonController.updateTag);
router.get('/tags/:tagCode/records', authenticateToken, commonController.getTagRecords);

router.get('/groups', authenticateToken, commonController.getGroups);
router.get('/groups/:groupCode/companies', authenticateToken, commonController.getGroupCompanies);
router.post('/addGroup', authenticateToken, commonController.addGroup);
router.put('/groups/:groupCode', authenticateToken, commonController.updateGroup);
router.delete('/groups/:groupCode', authenticateToken, commonController.deleteGroup);

router.post('/addEditor', authenticateToken, requireLevel(1, 2), commonController.addEditor);
router.post('/editEditor', authenticateToken, requireLevel(1), commonController.editEditor);

router.get('/dashboard/stats', authenticateToken, commonController.getDashboardStats);
router.get('/dashboard/activity', authenticateToken, commonController.getDashboardActivity);
router.get('/dashboard/myEntries', authenticateToken, commonController.getMyDailyEntries);
router.get('/reports/activityReport', authenticateToken, commonController.getActivityReport);
router.get('/reports/salesReport',    authenticateToken, commonController.getSalesReport);
router.get('/reports/tagReport',      authenticateToken, commonController.getTagReport);
router.get('/reports/vipInviteeReport', authenticateToken, commonController.getVipInviteeReport);
router.get('/reports/salesDataView',  authenticateToken, commonController.getSalesDataView);

router.get('/editor/:userCode', authenticateToken, requireLevel(1, 2), commonController.getEditorByCode);
router.put('/editor/:userCode', authenticateToken, requireLevel(1, 2), commonController.updateEditorByCode);

router.get('/admin/exhibitor-turned', authenticateToken, requireLevel(1), require('../controllers/exhibitorTurnedController').list);
router.get('/admin/exhibitor-turned/download', authenticateToken, requireLevel(1), require('../controllers/exhibitorTurnedController').list);

module.exports = router;
