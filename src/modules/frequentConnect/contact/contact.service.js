const Contact = require('./contact.model');
const User = require('../../auth/user.model');
const ApiError = require('../../../utils/apiError');
const { formatPhoneNumber } = require('../../../utils/sms.service');

class ContactService {
  /**
   * Normalize a phone number and ensure it has at least 10 digits.
   */
  _normalizePhone(phone) {
    const normalized = formatPhoneNumber(phone);
    if (!normalized || normalized.length < 10) {
      throw new ApiError(400, `Invalid phone number: ${phone}`);
    }
    return normalized;
  }

  /**
   * Sync a batch of phonebook contacts for an owner.
   * Deduplicates by normalized phone, upserts savedName into FCContact,
   * and returns which contacts are registered on Arangtik vs unregistered.
   */
  async syncContacts(ownerId, contacts) {
    if (!Array.isArray(contacts) || contacts.length === 0) {
      throw new ApiError(400, 'Contacts must be a non-empty array');
    }

    if (contacts.length > 500) {
      throw new ApiError(400, 'Cannot sync more than 500 contacts at once');
    }

    const deduped = new Map();
    let skippedCount = 0;
    for (const item of contacts) {
      const normalizedPhone = formatPhoneNumber(item?.phone);
      const rawName = item?.savedName ?? item?.name ?? item?.displayName ?? '';
      const savedName = String(rawName).trim();

      if (
        !normalizedPhone ||
        normalizedPhone.length < 10 ||
        !savedName ||
        savedName.length > 100
      ) {
        skippedCount += 1;
        continue;
      }
      deduped.set(normalizedPhone, savedName);
    }

    if (deduped.size === 0) {
      return { syncedCount: 0, skippedCount, registered: [], unregistered: [] };
    }

    const phones = Array.from(deduped.keys());
    const existingUsers = await User.find({ phone: { $in: phones } })
      .select('_id phone name profileImage status')
      .lean();

    const userByPhone = new Map(existingUsers.map((u) => [u.phone, u]));

    const ops = phones.map((phone) => {
      const user = userByPhone.get(phone);
      return {
        updateOne: {
          filter: { ownerId, phone },
          update: {
            $set: {
              savedName: deduped.get(phone),
              contactUserId: user ? user._id : null,
            },
          },
          upsert: true,
        },
      };
    });

    await Contact.bulkWrite(ops, { ordered: false });

    const registered = [];
    const unregistered = [];

    for (const phone of phones) {
      const savedName = deduped.get(phone);
      const user = userByPhone.get(phone);
      if (user) {
        registered.push({
          userId: user._id,
          phone,
          savedName,
          profileName: user.name || '',
          profileImage: user.profileImage || '',
          status: user.status || '',
        });
      } else {
        unregistered.push({
          phone,
          savedName,
        });
      }
    }

    return {
      syncedCount: phones.length,
      skippedCount,
      registered,
      unregistered,
    };
  }

  /**
   * Create or update a single saved contact for an owner.
   */
  async upsertContact(ownerId, { phone, savedName, name, displayName }) {
    const normalizedPhone = this._normalizePhone(phone);
    const resolvedName = String(savedName ?? name ?? displayName ?? '').trim();

    if (!resolvedName) {
      throw new ApiError(400, 'Saved contact name is required');
    }

    const existingUser = await User.findOne({ phone: normalizedPhone })
      .select('_id phone name profileImage')
      .lean();

    const contact = await Contact.findOneAndUpdate(
      { ownerId, phone: normalizedPhone },
      {
        $set: {
          savedName: resolvedName,
          contactUserId: existingUser ? existingUser._id : null,
        },
      },
      { new: true, upsert: true, runValidators: true }
    ).lean();

    return contact;
  }

  /**
   * List saved contacts and resolve current Arangtik registrations by phone.
   */
  async getContacts(ownerId, query = {}) {
    const parsedPage = Math.max(1, parseInt(query.page, 10) || 1);
    const parsedLimit = Math.min(50, Math.max(1, parseInt(query.limit, 10) || 20));
    const skip = (parsedPage - 1) * parsedLimit;
    const filter = { ownerId };
    const searchTerm = typeof query.q === 'string' ? query.q.trim() : '';

    if (searchTerm) {
      const escapedTerm = searchTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchConditions = [{ savedName: { $regex: escapedTerm, $options: 'i' } }];
      const phoneDigits = searchTerm.replace(/\D/g, '');
      if (phoneDigits) {
        searchConditions.push({ phone: { $regex: phoneDigits } });
      }
      filter.$or = searchConditions;
    }

    const [contacts, total] = await Promise.all([
      Contact.find(filter)
        .sort({ savedName: 1, _id: 1 })
        .skip(skip)
        .limit(parsedLimit)
        .lean(),
      Contact.countDocuments(filter),
    ]);

    // Resolve by phone at read time so contacts who register after the last
    // sync appear as registered without requiring another device sync.
    const users = contacts.length
      ? await User.find({ phone: { $in: contacts.map((contact) => contact.phone) } })
          .select('_id phone name profileImage status')
          .lean()
      : [];
    const userByPhone = new Map(users.map((user) => [user.phone, user]));

    const results = contacts.map((contact) => {
      const contactUser = userByPhone.get(contact.phone) || null;
      return {
        ...contact,
        contactUserId: contactUser,
        isRegistered: Boolean(contactUser),
      };
    });

    return {
      results,
      pagination: {
        total,
        page: parsedPage,
        limit: parsedLimit,
        pages: Math.ceil(total / parsedLimit) || 1,
      },
    };
  }

  /**
   * Delete a saved contact for an owner by phone number.
   */
  async deleteContact(ownerId, phone) {
    const normalizedPhone = this._normalizePhone(phone);
    const deleted = await Contact.findOneAndDelete({
      ownerId,
      phone: normalizedPhone,
    }).lean();

    if (!deleted) {
      throw new ApiError(404, 'Saved contact not found');
    }

    return { deleted: true, phone: normalizedPhone };
  }

  /**
   * Fetch a Map<normalizedPhone, savedName> for a viewer in a single query.
   */
  async getSavedNameMap(viewerId, phones = []) {
    if (!viewerId || !Array.isArray(phones) || phones.length === 0) {
      return new Map();
    }

    const normalizedPhones = Array.from(
      new Set(
        phones
          .map((p) => formatPhoneNumber(p))
          .filter((p) => p && p.length >= 10)
      )
    );

    if (normalizedPhones.length === 0) {
      return new Map();
    }

    const contacts = await Contact.find({
      ownerId: viewerId,
      phone: { $in: normalizedPhones },
    })
      .select('phone savedName')
      .lean();

    return new Map(contacts.map((c) => [c.phone, c.savedName]));
  }

  /**
   * Resolve a display name for a target user/phone from the viewer's perspective.
   * Priority: viewer's savedName > target's profileName > phone.
   */
  resolveName({ phone, profileName }, savedNameMap) {
    const normalizedPhone = formatPhoneNumber(phone);
    const savedName = normalizedPhone ? savedNameMap.get(normalizedPhone) || '' : '';
    const cleanProfileName = profileName ? String(profileName).trim() : '';

    return {
      displayName: savedName || cleanProfileName || normalizedPhone || '',
      isSavedContact: Boolean(savedName),
      savedName: savedName || null,
      profileName: cleanProfileName,
    };
  }
}

module.exports = new ContactService();
