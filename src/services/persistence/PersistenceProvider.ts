import { IPersistenceStore } from './IPersistenceStore';
import { serverDurableStore, ServerDurableStore } from './ServerDurableStore';
import { postgresPersistenceAdapter, PostgresPersistenceAdapter } from './PostgresPersistenceAdapter';

let activeStoreOverride: IPersistenceStore | null = null;

/**
 * PersistenceProvider
 * 
 * Gestionnaire centralisé du backend de persistance pour Plana (Phase 44).
 * Permet la sélection explicite et contrôlée entre le stockage fichier (développement/tests)
 * et le stockage relationnel PostgreSQL (production multi-instances).
 * 
 * RÈGLE D'OR : Aucun fallback silencieux de PostgreSQL vers le stockage fichier en production !
 */
export class PersistenceProvider {
  /**
   * Retourne l'instance de persistance active
   */
  static getStore(): IPersistenceStore {
    if (activeStoreOverride) {
      return activeStoreOverride;
    }

    // En environnement navigateur, Plana utilise l'adaptateur mémoire client sans connexion DB directe
    if (typeof window !== 'undefined') {
      return serverDurableStore;
    }

    const backend = (process.env.PLANA_PERSISTENCE_BACKEND || 'file').toLowerCase().trim();

    if (backend === 'postgres') {
      const dbUrl = process.env.DATABASE_URL;
      if (!dbUrl || dbUrl.trim().length === 0) {
        throw new Error(
          'FATAL_CONFIG_ERROR: PLANA_PERSISTENCE_BACKEND=postgres est spécifié mais la variable DATABASE_URL est manquante ou vide. Aucun fallback silencieux n\'est autorisé.'
        );
      }
      return postgresPersistenceAdapter;
    }

    // Par défaut : adaptateur fichier
    return serverDurableStore;
  }

  /**
   * Permet d'injecter un store de persistance (pour les tests d'isolation)
   */
  static setStore(store: IPersistenceStore | null): void {
    activeStoreOverride = store;
  }

  /**
   * Indique le type de backend actuellement sélectionné
   */
  static getBackendType(): 'file' | 'postgres' | 'memory' {
    return this.getStore().getStorageType();
  }
}

export const getPersistenceStore = (): IPersistenceStore => PersistenceProvider.getStore();
export const setPersistenceStore = (store: IPersistenceStore | null): void => PersistenceProvider.setStore(store);
