import { prisma } from '../prisma';
import { roomManager } from './RoomManager';
import { getIO } from '../sockets';
import { SOCKET_EVENTS, PetType, PetState } from '@havenworld/shared';
import { QuestService } from './QuestService';
import { AchievementService } from './AchievementService';
import { logger } from '../monitoring/logger';

interface ActivePetSession {
  id: string;
  ownerId: string;
  petType: PetType;
  name: string;
  state: PetState;
  stateTimer: number; // seconds remaining in current state
  x: number;
  y: number;
  z: number;
  targetX: number;
  targetY: number;
  targetZ: number;
}

export class PetManager {
  private static activePets = new Map<string, ActivePetSession>(); // petId -> session
  private static tickerInterval: NodeJS.Timeout | null = null;

  /**
   * Initializes the 2-second AI state machine ticker
   */
  static init() {
    if (this.tickerInterval) return;
    this.tickerInterval = setInterval(() => {
      this.tick();
    }, 2000);
  }

  /**
   * Adopts a new pet companion
   */
  static async adoptPet(userId: string, petType: PetType, name: string) {
    const cleanName = (name || petType).trim().slice(0, 16);

    const pet = await prisma.pet.create({
      data: {
        ownerId: userId,
        petType,
        name: cleanName,
        happiness: 100,
        hunger: 100,
      },
    });

    const session: ActivePetSession = {
      id: pet.id,
      ownerId: userId,
      petType,
      name: cleanName,
      state: 'IDLE',
      stateTimer: 4,
      x: 0,
      y: 0,
      z: 0,
      targetX: 0,
      targetY: 0,
      targetZ: 0,
    };

    this.activePets.set(pet.id, session);

    const io = getIO();
    if (io) {
      io.to(`user:${userId}`).emit(SOCKET_EVENTS.PET_ADOPTED, { pet });
    }

    await AchievementService.checkAndAward(userId, 'ADOPT_PET', { petType });
    return pet;
  }

  /**
   * Feeds a pet to restore hunger and happiness
   */
  static async feedPet(userId: string, petId: string) {
    const pet = await prisma.pet.findUnique({ where: { id: petId } });
    if (!pet || pet.ownerId !== userId) throw new Error('Pet not found');

    const updated = await prisma.pet.update({
      where: { id: petId },
      data: {
        hunger: Math.min(100, pet.hunger + 30),
        happiness: Math.min(100, pet.happiness + 15),
        lastFedAt: new Date(),
      },
    });

    // Trigger reaction
    this.triggerReaction(petId, '❤');

    await QuestService.incrementProgress(userId, 'FEED_PET', 1);
    return updated;
  }

  /**
   * Renames a pet (verifying ownership and syncing active session)
   */
  static async namePet(userId: string, petId: string, name: string) {
    const pet = await prisma.pet.findUnique({ where: { id: petId } });
    if (!pet || pet.ownerId !== userId) {
      throw new Error('Pet not found or unauthorized');
    }

    const cleanName = name.trim().slice(0, 16);
    const updated = await prisma.pet.update({
      where: { id: petId },
      data: { name: cleanName },
    });

    const session = this.activePets.get(petId);
    if (session) {
      session.name = cleanName;
    }

    return updated;
  }

  /**
   * Ensures all persisted pets owned by a player are loaded into activePets
   */
  static async ensureOwnerPetsLoaded(userId: string, spawnX = 0, spawnZ = 0) {
    const pets = await prisma.pet.findMany({ where: { ownerId: userId } });
    for (const pet of pets) {
      if (!this.activePets.has(pet.id)) {
        this.activePets.set(pet.id, {
          id: pet.id,
          ownerId: userId,
          petType: pet.petType as PetType,
          name: pet.name,
          state: 'IDLE',
          stateTimer: 4,
          x: spawnX,
          y: 0,
          z: spawnZ,
          targetX: spawnX,
          targetY: 0,
          targetZ: spawnZ,
        });
      }
    }
    return pets;
  }

  /**
   * Triggers an emotional reaction emote for a pet
   */
  static triggerReaction(petId: string, emote: '❤' | '💤' | '♫' | '❕') {
    const session = this.activePets.get(petId);
    if (!session) return;

    const owner = roomManager.getPlayer(session.ownerId);
    if (!owner) return;

    const io = getIO();
    if (io) {
      io.to(owner.roomId).emit(SOCKET_EVENTS.PET_REACT, {
        petId,
        emote,
      });
    }
  }

  /**
   * 2-second AI state machine tick
   */
  private static tick() {
    const io = getIO();
    if (!io) return;

    for (const [petId, pet] of this.activePets) {
      const owner = roomManager.getPlayer(pet.ownerId);
      if (!owner) continue; // owner offline / not in room

      pet.stateTimer -= 2;

      // State transitions based on personality
      if (pet.stateTimer <= 0) {
        if (pet.petType === 'DOG') {
          // Dogs stay glued to owner
          pet.state = 'FOLLOW';
          pet.stateTimer = 4;
        } else if (pet.petType === 'CAT') {
          // Cats alternate wander, idle, and sit
          const roll = Math.random();
          if (roll < 0.45) pet.state = 'WANDER';
          else if (roll < 0.75) pet.state = 'IDLE';
          else pet.state = 'FOLLOW';
          pet.stateTimer = 6;
        } else if (pet.petType === 'BABY_DRAGON') {
          // Dragons react and follow frequently
          const roll = Math.random();
          if (roll < 0.3) {
            pet.state = 'REACT';
            this.triggerReaction(petId, '♫');
          } else {
            pet.state = 'FOLLOW';
          }
          pet.stateTimer = 4;
        }
      }

      // Compute target position based on state
      if (pet.state === 'FOLLOW') {
        // Position slightly behind owner
        pet.targetX = owner.x + (Math.random() - 0.5) * 1.5;
        pet.targetY = owner.y;
        pet.targetZ = (owner.z ?? 0) - 1.2;
      } else if (pet.state === 'WANDER') {
        pet.targetX = pet.x + (Math.random() - 0.5) * 4.0;
        pet.targetY = 0;
        pet.targetZ = pet.z + (Math.random() - 0.5) * 4.0;
      }

      // Smooth step towards target
      pet.x += (pet.targetX - pet.x) * 0.4;
      pet.z += (pet.targetZ - pet.z) * 0.4;

      io.to(owner.roomId).emit(SOCKET_EVENTS.PET_STATE_UPDATE, {
        petId,
        state: pet.state,
        position: { x: pet.x, y: pet.y, z: pet.z },
        targetPosition: { x: pet.targetX, y: pet.targetY, z: pet.targetZ },
      });
    }
  }

  /**
   * Evaluates pet's loyalty level and unlocked perks based on current happiness and hunger
   */
  static async getPetLoyalty(petId: string) {
    const pet = await prisma.pet.findUnique({ where: { id: petId } });
    if (!pet) throw new Error('Pet not found');
    return calculatePetLoyalty(pet.happiness, pet.hunger);
  }

  /**
   * Decays an individual pet's hunger and happiness with lower-bound clamping at 0
   */
  static async decayPet(petId: string, hungerLoss: number = 5, happinessLoss: number = 3) {
    const pet = await prisma.pet.findUnique({ where: { id: petId } });
    if (!pet) throw new Error('Pet not found');

    const newHunger = Math.max(0, pet.hunger - hungerLoss);
    const newHappiness = Math.max(0, pet.happiness - happinessLoss);

    const updated = await prisma.pet.update({
      where: { id: petId },
      data: {
        hunger: newHunger,
        happiness: newHappiness,
      },
    });

    // If starving or sulking, trigger reactive emote
    if (newHunger <= 20) {
      this.triggerReaction(petId, '❕');
    } else if (newHappiness <= 20) {
      this.triggerReaction(petId, '💤');
    }

    return updated;
  }

  /**
   * Hourly decay of hunger and happiness across all pets in the database
   */
  static async decayAllPets(): Promise<number> {
    try {
      const count = await prisma.$executeRaw`
        UPDATE "pets"
        SET "hunger" = GREATEST(0, "hunger" - 5),
            "happiness" = GREATEST(0, "happiness" - 3)
      `;
      return Number(count);
    } catch (err) {
      logger.error('[PetManager] Error decaying pet stats:', err);
      return 0;
    }
  }

  /**
   * Performs a trick with the pet companion if loyalty tier and energy permit
   */
  static async performTrick(userId: string, petId: string, trick: PetTrick): Promise<{
    trick: PetTrick;
    success: boolean;
    happinessGain: number;
    message: string;
  }> {
    const pet = await prisma.pet.findUnique({ where: { id: petId } });
    if (!pet || pet.ownerId !== userId) {
      throw new Error('Pet not found or unauthorized');
    }

    const loyalty = calculatePetLoyalty(pet.happiness, pet.hunger);
    const trickDef = PET_TRICKS[trick];
    if (!trickDef) {
      throw new Error(`Unknown trick: ${trick}`);
    }

    const loyaltyOrder: PetLoyaltyLevel[] = ['ACQUAINTANCE', 'FRIEND', 'DEVOTED', 'BEST_FRIEND', 'SOULMATE'];
    const currentTierIndex = loyaltyOrder.indexOf(loyalty.level);
    const requiredTierIndex = loyaltyOrder.indexOf(trickDef.requiredLoyalty);

    if (currentTierIndex < requiredTierIndex) {
      throw new Error(
        `Pet cannot perform trick '${trickDef.name}'. Requires loyalty ${trickDef.requiredLoyalty} (current: ${loyalty.level})`
      );
    }

    if (pet.hunger < 15) {
      throw new Error(`Pet is too hungry to perform trick '${trickDef.name}'. Feed your pet first!`);
    }

    // Boost happiness, slightly consume energy
    const updatedHappiness = Math.min(100, pet.happiness + trickDef.happinessReward);
    const updatedHunger = Math.max(0, pet.hunger - trickDef.energyCost);

    await prisma.pet.update({
      where: { id: petId },
      data: {
        happiness: updatedHappiness,
        hunger: updatedHunger,
      },
    });

    this.triggerReaction(petId, trickDef.emote);

    return {
      trick,
      success: true,
      happinessGain: trickDef.happinessReward,
      message: `${pet.name} happily performed ${trickDef.name}!`,
    };
  }

  /**
   * Grooms pet companion to restore happiness and reinforce bond
   */
  static async groomPet(userId: string, petId: string): Promise<{
    happiness: number;
    cleaned: boolean;
    message: string;
  }> {
    const pet = await prisma.pet.findUnique({ where: { id: petId } });
    if (!pet || pet.ownerId !== userId) {
      throw new Error('Pet not found or unauthorized');
    }

    const updated = await prisma.pet.update({
      where: { id: petId },
      data: {
        happiness: Math.min(100, pet.happiness + 20),
      },
    });

    this.triggerReaction(petId, '❤');

    return {
      happiness: updated.happiness,
      cleaned: true,
      message: `${pet.name} feels refreshed and groomed!`,
    };
  }

  /**
   * Feeds pet a specialty treat with custom bonus rewards
   */
  static async feedPetTreat(
    userId: string,
    petId: string,
    treat: 'COOKIE' | 'FISH_SNACK' | 'GOLDEN_APPLE'
  ): Promise<{
    hunger: number;
    happiness: number;
    treat: string;
    message: string;
  }> {
    const pet = await prisma.pet.findUnique({ where: { id: petId } });
    if (!pet || pet.ownerId !== userId) {
      throw new Error('Pet not found or unauthorized');
    }

    let hungerBoost = 25;
    let happinessBoost = 20;
    if (treat === 'FISH_SNACK') {
      hungerBoost = 35;
      happinessBoost = 25;
    } else if (treat === 'GOLDEN_APPLE') {
      hungerBoost = 50;
      happinessBoost = 40;
    }

    const updated = await prisma.pet.update({
      where: { id: petId },
      data: {
        hunger: Math.min(100, pet.hunger + hungerBoost),
        happiness: Math.min(100, pet.happiness + happinessBoost),
        lastFedAt: new Date(),
      },
    });

    this.triggerReaction(petId, '♫');
    await QuestService.incrementProgress(userId, 'FEED_PET', 1);

    return {
      hunger: updated.hunger,
      happiness: updated.happiness,
      treat,
      message: `${pet.name} savored the delicious ${treat}!`,
    };
  }
}

export type PetLoyaltyLevel = 'ACQUAINTANCE' | 'FRIEND' | 'DEVOTED' | 'BEST_FRIEND' | 'SOULMATE';
export type PetTrick = 'SIT' | 'SPIN' | 'BEG' | 'BACKFLIP' | 'DANCE' | 'SLEEP';

export interface PetTrickDefinition {
  name: string;
  requiredLoyalty: PetLoyaltyLevel;
  happinessReward: number;
  energyCost: number;
  emote: '❤' | '💤' | '♫' | '❕';
}

export const PET_TRICKS: Record<PetTrick, PetTrickDefinition> = {
  SIT: {
    name: 'Sit & Stay',
    requiredLoyalty: 'ACQUAINTANCE',
    happinessReward: 5,
    energyCost: 2,
    emote: '❤',
  },
  SPIN: {
    name: 'Joyful Spin',
    requiredLoyalty: 'FRIEND',
    happinessReward: 8,
    energyCost: 4,
    emote: '♫',
  },
  BEG: {
    name: 'Cute Beg',
    requiredLoyalty: 'DEVOTED',
    happinessReward: 10,
    energyCost: 5,
    emote: '❤',
  },
  BACKFLIP: {
    name: 'Acrobatic Backflip',
    requiredLoyalty: 'BEST_FRIEND',
    happinessReward: 15,
    energyCost: 8,
    emote: '❕',
  },
  DANCE: {
    name: 'Victory Dance',
    requiredLoyalty: 'SOULMATE',
    happinessReward: 20,
    energyCost: 10,
    emote: '♫',
  },
  SLEEP: {
    name: 'Nap Time',
    requiredLoyalty: 'FRIEND',
    happinessReward: 6,
    energyCost: 1,
    emote: '💤',
  },
};

export function calculatePetLoyalty(happiness: number, hunger: number): {
  level: PetLoyaltyLevel;
  score: number;
  perks: string[];
} {
  const compositeScore = Math.round((happiness * 0.6) + (hunger * 0.4));
  if (compositeScore >= 90) {
    return {
      level: 'SOULMATE',
      score: compositeScore,
      perks: ['Exclusive golden aura', 'Faster follow speed', 'Heart emote bursts', '+10% XP bonus'],
    };
  } else if (compositeScore >= 75) {
    return {
      level: 'BEST_FRIEND',
      score: compositeScore,
      perks: ['Playful trick animations', 'Heart emote bursts', '+5% XP bonus'],
    };
  } else if (compositeScore >= 50) {
    return {
      level: 'DEVOTED',
      score: compositeScore,
      perks: ['Follows closely', 'Occasional happy emotes'],
    };
  } else if (compositeScore >= 25) {
    return {
      level: 'FRIEND',
      score: compositeScore,
      perks: ['Standard companionship'],
    };
  } else {
    return {
      level: 'ACQUAINTANCE',
      score: compositeScore,
      perks: ['Needs food and attention'],
    };
  }
}


