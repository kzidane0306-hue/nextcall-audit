import "server-only";
import { Prospect, PipelineStatus, PriorityLevel, PriorityBreakdown, Note, OutreachSequenceState, OpportunityScore, Business, EnrichmentStatus } from "@/types";
import { getProspectsCollection } from "@/lib/db";
import { logger } from "@/lib/logger";
import { randomUUID } from "crypto";

import { getErrorMessage } from "@/lib/errors";
export class ProspectPersistenceService {
  
  /**
   * Creates a new prospect record for a given business with a durable snapshot.
   */
  async createProspect(
    businessId: string, 
    contactEmail: string | null, 
    opportunityScore?: OpportunityScore | null,
    business?: Business | null
  ): Promise<Prospect | null> {
    try {
      const collection = await getProspectsCollection();
      
      // Check if prospect already exists for this business
      const existing = await collection.findOne({ businessId });
      if (existing) {
        logger.info(`[ProspectPersistenceService] Prospect already exists for business ${businessId}.`);
        // Update snapshot if business data is provided
        if (business) {
          await collection.updateOne(
            { businessId },
            { 
              $set: { 
                businessSnapshot: this.createSnapshot(business),
                opportunityScore: opportunityScore || (existing as { opportunityScore?: number | null }).opportunityScore || null,
                updatedAt: new Date().toISOString() 
              } 
            }
          );
          const updated = await collection.findOne({ businessId });
          return updated as unknown as Prospect;
        }
        return existing as unknown as Prospect;
      }

      const now = new Date().toISOString();
    
      // The Facebook page read off the About screenshot's address bar lands on
      // the prospect at creation, so the pipeline's Facebook box can filter on
      // it without touching the businesses collection.
      const facebookUrl = (business?.metadata?.facebookUrl as string | undefined) ?? null;

      const newProspect: Prospect = {
        id: randomUUID(),
        businessId,
        pipelineStatus: 'NEW',
        outreachState: 'UNCONTACTED',
        priorityScore: null,
        priorityLevel: null,
        priorityBreakdown: null,
        businessSnapshot: business ? this.createSnapshot(business) : null,
        opportunityScore: opportunityScore || null,
        viewAddedAt: null,
        viewedAt: null,
        viewedCount: 0,
        contactEmail,
        lastContactedAt: null,
        nextFollowUpAt: null,
        notes: [],
        isSuppressed: false,
        suppressionReason: null,
        ...(facebookUrl ? { facebookUrl, facebookStatus: 'READY' as const } : {}),
        createdAt: now,
        updatedAt: now,
      };
      
      await collection.insertOne(newProspect);
      logger.info(`[ProspectPersistenceService] Created new prospect ${newProspect.id} for business ${businessId}.`);
      
      return newProspect;
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to create prospect for ${businessId}:`, getErrorMessage(error));
      return null;
    }
  }

  private createSnapshot(business: Business): Prospect['businessSnapshot'] {
    return {
      name: business.name,
      phone: business.phone || null,
      website: business.website || null,
      facebookUrl: (business.metadata?.facebookUrl as string | undefined) || null,
      location: business.location || null,
      rating: business.rating ?? null,
      reviewCount: business.reviewCount ?? null,
      categories: business.categories || null,
      enrichmentStatus: (business.enrichment?.status as EnrichmentStatus) || null,
      enrichmentCompletedAt: business.enrichment?.completedAt || null,
      preferredEmail: business.enrichment?.preferredEmail || null,
      emails: business.enrichment?.emails?.map(e => e.address) || [],
      bookingDetected: business.enrichment?.booking?.detected || false,
      bookingUrl: business.enrichment?.booking?.url || null,
      socialPlatforms: business.enrichment?.socialProfiles?.map(s => s.platform) || [],
      socialProfiles: business.enrichment?.socialProfiles?.map(({ platform, url }) => ({ platform, url })) || [],
      sourceProviders: business.sourceProviders || [],
      sources: business.sources || [],
      crawlQuality: business.enrichment?.crawlMetadata?.crawlQuality || null,
    };
  }

  /**
   * Fetches a single prospect by its ID.
   */
  async getProspectById(id: string): Promise<Prospect | null> {
    try {
      const collection = await getProspectsCollection();
      const doc = await collection.findOne({ id });
      return doc as unknown as Prospect | null;
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to get prospect ${id}:`, getErrorMessage(error));
      return null;
    }
  }

  /**
   * Fetches a prospect by the associated Business ID.
   */
  async getProspectByBusinessId(businessId: string): Promise<Prospect | null> {
    try {
      const collection = await getProspectsCollection();
      const doc = await collection.findOne({ businessId });
      return doc as unknown as Prospect | null;
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to get prospect by business ${businessId}:`, getErrorMessage(error));
      return null;
    }
  }

  /**
   * Fetches all prospects, optionally filtered by status.
   */
  /**
   * Pipeline housekeeping: prospects that have sat UNCONTACTED (no email ever
   * sent to them) longer than `olderThanDays` are deleted — the operator's
   * rule: a lead that waited a month without a sendable address is dead
   * weight. Only the prospect row goes; the business and its audits stay.
   */
  async deleteStaleUncontacted(
    options: { olderThanDays?: number; maxDelete?: number } = {}
  ): Promise<{ deleted: number; samples: string[] }> {
    const olderThanDays = Math.max(1, options.olderThanDays ?? 30);
    const maxDelete = Math.max(1, options.maxDelete ?? 200);
    const cutoffMs = Date.now() - olderThanDays * 86_400_000;

    try {
      const collection = await getProspectsCollection();
      const rows = (await collection
        .find({ outreachState: "UNCONTACTED" }, { limit: 500 })
        .toArray()) as unknown as { id?: string; businessName?: string; createdAt?: string }[];

      const stale = rows.filter((row) => {
        const created = Date.parse(row.createdAt ?? "");
        return Number.isFinite(created) && created < cutoffMs && Boolean(row.id);
      });

      if (stale.length === 0) return { deleted: 0, samples: [] };

      let deleted = 0;
      const samples: string[] = [];
      for (const row of stale.slice(0, maxDelete)) {
        try {
          await collection.deleteOne({ id: row.id });
          deleted += 1;
          if (samples.length < 5) {
            samples.push(row.businessName ?? String(row.id));
          }
        } catch (error) {
          logger.warn(
            `[Prospects] Could not delete stale prospect ${row.id}:`,
            getErrorMessage(error)
          );
        }
      }
      logger.info(
        `[Prospects] Stale-cleanup: ${deleted} UNCONTACTED prospect(s) older than ${olderThanDays} day(s) deleted.`
      );
      return { deleted, samples };
    } catch (error) {
      logger.warn("[Prospects] Stale-cleanup failed:", getErrorMessage(error));
      return { deleted: 0, samples: [] };
    }
  }

  async getAllProspects(statusFilter?: PipelineStatus): Promise<Prospect[]> {
    try {
      const collection = await getProspectsCollection();
      const query = statusFilter ? { pipelineStatus: statusFilter } : {};
      
      // Sort by nextFollowUpAt ascending (nulls usually sort first or last depending on DB, we can handle UI side)
      const cursor = collection.find(query);
      const docs = await cursor.toArray();
      
      return docs as unknown as Prospect[];
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to get all prospects:`, getErrorMessage(error));
      return [];
    }
  }

  /**
   * Auto-send's fetch: only NEW + UNCONTACTED prospects, filtered server-side.
   * getAllProspects() loads every prospect (1000+ rows on the free Astra tier)
   * and regularly blows the 30 s command timeout, silently emptying a send
   * pass; this targeted read stays small and fast.
   */
  async getUncontactedProspects(limit = 500): Promise<Prospect[]> {
    try {
      const collection = await getProspectsCollection();
      const docs = await collection
        .find({ pipelineStatus: "NEW", outreachState: "UNCONTACTED" }, { limit })
        .toArray();
      return docs as unknown as Prospect[];
    } catch (error) {
      logger.error(
        `[ProspectPersistenceService] Failed to get uncontacted prospects:`,
        getErrorMessage(error)
      );
      return [];
    }
  }

  /**
   * Updates the pipeline status of a prospect.
   */
  async updateStatus(id: string, status: PipelineStatus): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      await collection.updateOne(
        { id },
        { $set: { pipelineStatus: status, updatedAt: new Date().toISOString() } }
      );
      logger.info(`[ProspectPersistenceService] Updated status to ${status} for prospect ${id}.`);
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to update status for ${id}:`, getErrorMessage(error));
    }
  }

  /**
   * Advances the pipeline status after a successful email send.
   * Initial send: NEW/READY_TO_CONTACT -> CONTACTED.
   * Follow-up send: NEW/READY_TO_CONTACT/CONTACTED -> FOLLOW_UP.
   * Never overwrites manual or terminal stages (QUALIFIED, CONVERTED,
   * UNQUALIFIED, CLOSED_LOST).
   */
  async advancePipelineStatusForContact(id: string, nextStatus: 'CONTACTED' | 'FOLLOW_UP'): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      const fromStatuses: PipelineStatus[] = nextStatus === 'CONTACTED'
        ? ['NEW', 'READY_TO_CONTACT']
        : ['NEW', 'READY_TO_CONTACT', 'CONTACTED'];
      const result = await collection.updateOne(
        { id, pipelineStatus: { $in: fromStatuses } },
        { $set: { pipelineStatus: nextStatus, updatedAt: new Date().toISOString() } }
      );
      if (result.modifiedCount > 0) {
        logger.info(`[ProspectPersistenceService] Advanced pipelineStatus to ${nextStatus} for prospect ${id}.`);
      }
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to advance pipeline status for ${id}:`, getErrorMessage(error));
    }
  }

  /**
   * Sets the next follow-up date.
   */
  async setNextFollowUp(id: string, date: string | null): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      await collection.updateOne(
        { id },
        { $set: { nextFollowUpAt: date, updatedAt: new Date().toISOString() } }
      );
      logger.info(`[ProspectPersistenceService] Set next follow-up to ${date} for prospect ${id}.`);
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to set follow-up for ${id}:`, getErrorMessage(error));
    }
  }


/**
   * Sets the last contacted timestamp.
   */
  async updateLastContacted(id: string, date: string): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      await collection.updateOne(
        { id },
        { $set: { lastContactedAt: date, updatedAt: date } }
      );
      logger.info(`[ProspectPersistenceService] Updated lastContactedAt to ${date} for prospect ${id}.`);
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to update lastContacted for ${id}:`, getErrorMessage(error));
    }
  }

  /**
   * Updates the manually entered contact email for a prospect.
   * All outreach (initial audit email + follow-ups) will send to this address.
   */
  async updateContactEmail(id: string, email: string | null): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      await collection.updateOne(
        { id },
        { $set: { contactEmail: email, updatedAt: new Date().toISOString() } }
      );
      logger.info(`[ProspectPersistenceService] Updated contact email for prospect ${id}: ${email}`);
    } catch (error) {
logger.error(`[ProspectPersistenceService] Failed to update contact email for ${id}:`, getErrorMessage(error));
    }
  }


  /**
   * Adds a timestamped note to the prospect's embedded notes array.
   */
  async addNote(id: string, text: string): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      const newNote: Note = {
        id: randomUUID(),
        text,
        createdAt: new Date().toISOString(),
      };

      await collection.updateOne(
        { id },
        { 
          $push: { notes: newNote }, 
          $set: { updatedAt: new Date().toISOString() } 
        }
      );
      logger.info(`[ProspectPersistenceService] Added note to prospect ${id}.`);
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to add note for ${id}:`, getErrorMessage(error));
    }
  }

    /**
   * NEW: Updates the explicit outreach sequence state.
   */
  async updateOutreachState(id: string, state: OutreachSequenceState): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      await collection.updateOne(
        { id },
        { $set: { outreachState: state, updatedAt: new Date().toISOString() } }
      );
      logger.info(`[ProspectPersistenceService] Updated outreachState to ${state} for prospect ${id}.`);
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to update outreach state for ${id}:`, getErrorMessage(error));
    }
  }


   /**
   * NEW: Updates the suppression status of a prospect.
   * Used when an email bounces or a prospect unsubscribes.
   */
  async updateSuppression(id: string, isSuppressed: boolean, reason: string | null): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      await collection.updateOne(
        { id },
        { $set: { 
            isSuppressed, 
            suppressionReason: reason, 
            updatedAt: new Date().toISOString() 
          } 
        }
      );
      logger.info(`[ProspectPersistenceService] Updated suppression for ${id}: ${isSuppressed} (${reason})`);
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to update suppression for ${id}:`, getErrorMessage(error));
    }
  } 


  /**
   * NEW: Atomically claims an outreach state transition.
   * Prevents race conditions where two requests try to send the same stage.
   */
  async claimOutreachState(
    id: string, 
    expectedState: OutreachSequenceState, 
    newState: OutreachSequenceState
  ): Promise<boolean> {
    try {
      const collection = await getProspectsCollection();
      const result = await collection.findOneAndUpdate(
        { id, outreachState: expectedState },
        { $set: { outreachState: newState, updatedAt: new Date().toISOString() } },
        { returnDocument: 'after' }
      );
      return !!result;
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to claim state for ${id}:`, getErrorMessage(error));
      return false;
    }
  }

  /**
   * NEW: Reverts the outreach state if the email send fails after claiming.
   */
  async revertOutreachState(id: string, revertToState: OutreachSequenceState): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      await collection.updateOne(
        { id },
        { $set: { outreachState: revertToState, updatedAt: new Date().toISOString() } }
      );
      logger.warn(`[ProspectPersistenceService] Reverted outreach state to ${revertToState} for prospect ${id} due to send failure.`);
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to revert state for ${id}:`, getErrorMessage(error));
    }
  }

  /**
   * Marks a prospect as viewed (sets viewAddedAt if not already set, increments viewCount, updates viewedAt).
   */
  async markAsViewed(id: string): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      const now = new Date().toISOString();
      const prospect = await collection.findOne({ id });
      if (!prospect) return;
      const isFirstView = !prospect.viewAddedAt;
      const update: Record<string, unknown> = {
        viewedAt: now, 
        updatedAt: now,
        viewedCount: (prospect.viewedCount || 0) + 1,
      };
      if (isFirstView) {
        update.viewAddedAt = now;
      }
      await collection.updateOne(
        { id },
        { $set: update }
      );
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to mark as viewed ${id}:`, getErrorMessage(error));
    }
  }

  /**
   * Marks a prospect read because its audit email has already gone out.
   *
   * Called from every send path (manual button, auto-send pass, follow-up),
   * so the pipeline never keeps showing "New" on a business that was already
   * contacted. `viewedCount` is deliberately untouched — nobody actually
   * opened the prospect, so it must not inflate the engagement numbers.
   */
  async markAsReadAfterSend(id: string): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      const prospect = await collection.findOne({ id });
      if (!prospect || prospect.viewAddedAt) return;

      const now = new Date().toISOString();
      await collection.updateOne({ id }, { $set: { viewAddedAt: now, updatedAt: now } });
      logger.info(
        `[ProspectPersistenceService] Marked prospect ${id} read — its email was already sent.`
      );
    } catch (error) {
      logger.error(
        `[ProspectPersistenceService] Failed to mark ${id} read after the send:`,
        getErrorMessage(error)
      );
    }
  }

  /**
   * Marks a prospect read because the automation already handled it.
   *
   * When the AI writes and sends the audit email on its own, the operator has
   * nothing left to review — leaving the row as "unread / New" in the pipeline
   * just made the list look like it still needed attention. This sets
   * `viewAddedAt` (the flag the pipeline treats as read) but deliberately does
   * NOT bump `viewedCount`: nobody actually opened the prospect.
   */
  async markAsReadAfterAutomatedSend(id: string): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      const now = new Date().toISOString();
      const prospect = await collection.findOne({ id });
      if (!prospect) return;

      const update: Record<string, unknown> = {
        updatedAt: now,
        autoSentAt: now,
        readByAutomation: true,
      };

      // Only claim the "first read" slot if the operator has not already
      // opened it — a manual view keeps its own timestamp.
      if (!prospect.viewAddedAt) {
        update.viewAddedAt = now;
      }

      await collection.updateOne({ id }, { $set: update });
      logger.info(
        `[ProspectPersistenceService] Marked prospect ${id} read after the automated send.`
      );
    } catch (error) {
      logger.error(
        `[ProspectPersistenceService] Failed to mark ${id} read after the automated send:`,
        getErrorMessage(error)
      );
    }
  }

    /**
   * Permanently deletes a prospect record.
   */  async deleteProspect(id: string): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      await collection.deleteOne({ id });
      logger.info(`[ProspectPersistenceService] Deleted prospect ${id}.`);
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to delete prospect ${id}:`, getErrorMessage(error));
    }
  }

    /**
    * NEW: Updates the priority score, level, and breakdown for a prospect.
    */
  async updatePriority(
    id: string, 
    score: number | null, 
    level: PriorityLevel | null, 
    breakdown: PriorityBreakdown | null
  ): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      await collection.updateOne(
        { id },
        { $set: { 
            priorityScore: score, 
            priorityLevel: level, 
            priorityBreakdown: breakdown,
            updatedAt: new Date().toISOString() 
          } 
        }
      );
      logger.info(`[ProspectPersistenceService] Updated priority for ${id}: ${score} (${level})`);
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to update priority for ${id}:`, getErrorMessage(error));
    }
  }

  /**
   * Sets only the priority level (e.g. a manual override from the UI)
   * without wiping the computed score/breakdown used for list sorting.
   */
  async updatePriorityLevel(id: string, level: PriorityLevel): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      await collection.updateOne(
        { id },
        { $set: { 
            priorityLevel: level,
            updatedAt: new Date().toISOString() 
          } 
        }
      );
      logger.info(`[ProspectPersistenceService] Updated priority level for ${id}: ${level}`);
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to update priority level for ${id}:`, getErrorMessage(error));
    }
  }

  // --- FACEBOOK OUTREACH ---------------------------------------------------

  /**
   * Stamps the Facebook page URL (read off the About screenshot's address
   * bar) onto the prospect and marks it READY — that is the flag the
   * pipeline's Facebook box filters on. A prospect already marked SENT is
   * left alone so a re-run can never un-send it.
   */
  async setFacebookUrl(id: string, url: string): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      const prospect = (await collection.findOne({ id })) as unknown as Prospect | null;
      if (!prospect || prospect.facebookStatus === 'SENT') return;

      await collection.updateOne(
        { id },
        {
          $set: {
            facebookUrl: url,
            facebookStatus: 'READY',
            updatedAt: new Date().toISOString(),
          },
        }
      );
      logger.info(`[ProspectPersistenceService] Facebook page ready for prospect ${id}.`);
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to set Facebook URL for ${id}:`, getErrorMessage(error));
    }
  }

  /** Saves the AI-written Facebook message on the prospect. */
  async updateFacebookMessage(id: string, message: string): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      await collection.updateOne(
        { id },
        { $set: { facebookMessage: message, updatedAt: new Date().toISOString() } }
      );
      logger.info(`[ProspectPersistenceService] Facebook message saved for prospect ${id}.`);
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to save Facebook message for ${id}:`, getErrorMessage(error));
    }
  }

  /** The operator confirmed the message went out via a social channel. */
  async markFacebookSent(id: string, sentVia: Prospect["facebookSentVia"] = "facebook"): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      await collection.updateOne(
        { id },
        {
          $set: {
            facebookStatus: 'SENT',
            facebookSentAt: new Date().toISOString(),
            facebookSentVia: sentVia ?? "facebook",
            updatedAt: new Date().toISOString(),
          },
        }
      );
      logger.info(`[ProspectPersistenceService] Facebook message marked sent for prospect ${id}.`);
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to mark Facebook sent for ${id}:`, getErrorMessage(error));
    }
  }

  /** Undoes a premature "sent" mark (wrong click). */
  async resetFacebookSent(id: string): Promise<void> {
    try {
      const collection = await getProspectsCollection();
      await collection.updateOne(
        { id },
        {
          $set: {
            facebookStatus: 'READY',
            facebookSentAt: null,
            facebookSentVia: null,
            updatedAt: new Date().toISOString(),
          },
        }
      );
    } catch (error) {
      logger.error(`[ProspectPersistenceService] Failed to reset Facebook sent for ${id}:`, getErrorMessage(error));
    }
  }

}

export const prospectPersistenceService = new ProspectPersistenceService();