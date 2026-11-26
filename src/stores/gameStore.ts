import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import type {
  BrewResponse,
  CatalogResponse,
  CustomerOrder,
  Ingredient,
  Potion,
} from '../../shared/contracts.ts'
import { gameApi } from '../api/gameApi.ts'
import type {
  GameState,
  Notice,
  RewardChoice,
  RewardKind,
} from '../types/game.ts'
import {
  createInitialGameState,
  restoreGameState,
  saveGameState,
} from '../storage/gameStorage.ts'

const brewManaCost = 15

function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : 'Сталася невідома помилка. Спробуйте ще раз.'
}

function experienceNeeded(level: number): number {
  return 100 + Math.max(0, level - 1) * 40
}

export const useGameStore = defineStore('game', () => {
  const state = ref<GameState>(createInitialGameState())
  const catalog = ref<CatalogResponse | null>(null)
  const loading = ref(true)
  const brewing = ref(false)
  const selling = ref(false)
  const apiError = ref<string | null>(null)
  const storageError = ref<string | null>(null)
  const notice = ref<Notice | null>(null)

  const potionList = computed(
    () => catalog.value?.recipes.map((recipe) => recipe.potion) ?? [],
  )
  const pendingReward = computed<RewardKind | null>(
    () => state.value.pendingRewards[0] ?? null,
  )
  const canBrew = computed(
    () =>
      state.value.cauldronSlots.length === 2 &&
      state.value.mp >= brewManaCost,
  )
  const experiencePercent = computed(() =>
    Math.min(
      100,
      Math.round(
        (state.value.experience / state.value.experienceToNext) * 100,
      ),
    ),
  )

  watch(
    state,
    () => {
      try {
        saveGameState(state.value)
        storageError.value = null
      } catch (error) {
        storageError.value = `Не вдалося зберегти гру в цьому браузері: ${errorMessage(error)}`
        console.error('Game save failed:', error)
      }
    },
    { deep: true },
  )

  function showNotice(kind: Notice['kind'], message: string): void {
    notice.value = { kind, message }
  }

  function addExperience(amount: number): void {
    state.value.experience += amount

    while (state.value.experience >= state.value.experienceToNext) {
      state.value.experience -= state.value.experienceToNext
      state.value.level += 1
      state.value.experienceToNext = experienceNeeded(state.value.level)

      if (state.value.level % 5 === 0) {
        state.value.masterRank += 1
        state.value.pendingRewards.push('master')
      } else {
        state.value.pendingRewards.push('level')
      }
    }
  }

  function reduceCount(items: Record<string, number>, id: string): void {
    const nextCount = (items[id] ?? 0) - 1
    if (nextCount > 0) {
      items[id] = nextCount
    } else {
      delete items[id]
    }
  }

  function handleExplosion(
    result: Extract<BrewResponse, { outcome: 'explosion' }>,
  ): void {
    state.value.hp = Math.max(0, state.value.hp - result.damage)

    if (state.value.hp === 0) {
      state.value.level = 1
      state.value.experience = 0
      state.value.experienceToNext = experienceNeeded(1)
      state.value.maxHp = 100
      state.value.maxMp = 100
      state.value.hp = 100
      state.value.mp = 100
      state.value.masterRank = 0
      state.value.saleBonusPercent = 0
      state.value.marketDiscountPercent = 0
      state.value.pendingRewards = []
      showNotice(
        'error',
        'Алхімік загинув у вибуху. Рівень і ранги майстра скинуті; золото, речі та відкриті рецепти збережені.',
      )
      return
    }

    showNotice(
      result.critical ? 'error' : 'warning',
      `${result.message} Втрата здоров’я: ${result.damage}.`,
    )
  }

  async function initialize(): Promise<void> {
    loading.value = true
    apiError.value = null

    const restored = restoreGameState()
    Object.assign(state.value, restored.state)

    if (restored.warning) showNotice('warning', restored.warning)

    try {
      catalog.value = await gameApi.getCatalog()

      if (state.value.customerOrders.length === 0) {
        state.value.customerOrders = await gameApi.getOrders(3)
      } else {
        const hasDuplicates =
          new Set(
            state.value.customerOrders.map(
              (order) => order.requestedPotionId,
            ),
          ).size < state.value.customerOrders.length

        if (
          hasDuplicates &&
          state.value.customerOrders.length <= catalog.value.recipes.length
        ) {
          state.value.customerOrders = await gameApi.getOrders(
            state.value.customerOrders.length,
          )
        }
      }
    } catch (error) {
      apiError.value = errorMessage(error)
    } finally {
      loading.value = false
    }
  }

  function buyIngredient(ingredient: Ingredient): void {
    const price = Math.max(
      1,
      Math.ceil(
        ingredient.price *
          (1 - state.value.marketDiscountPercent / 100),
      ),
    )

    if (state.value.gold < price) {
      showNotice(
        'warning',
        `Потрібно ще ${price - state.value.gold} золотих монет.`,
      )
      return
    }

    state.value.gold -= price
    state.value.ingredients[ingredient.id] =
      (state.value.ingredients[ingredient.id] ?? 0) + 1
    showNotice('success', `Придбано: ${ingredient.name}.`)
  }

  function selectIngredient(ingredientId: string): void {
    if (state.value.cauldronSlots.length === 2) {
      showNotice('info', 'У казані вже зайняті обидва слоти.')
      return
    }

    const selectedCount = state.value.cauldronSlots.filter(
      (id) => id === ingredientId,
    ).length

    if ((state.value.ingredients[ingredientId] ?? 0) <= selectedCount) {
      showNotice('warning', 'Цього інгредієнта немає в коморі.')
      return
    }

    state.value.cauldronSlots.push(ingredientId)
  }

  function returnIngredient(slotIndex: number): void {
    state.value.cauldronSlots.splice(slotIndex, 1)
  }

  async function brew(): Promise<void> {
    if (!canBrew.value || brewing.value) return

    const ingredients = [...state.value.cauldronSlots] as [string, string]
    brewing.value = true
    apiError.value = null

    try {
      const result = await gameApi.brew(ingredients)
      state.value.mp = Math.max(0, state.value.mp - brewManaCost)
      state.value.cauldronSlots = []
      ingredients.forEach((ingredientId) =>
        reduceCount(state.value.ingredients, ingredientId),
      )

      if (result.outcome === 'success') {
        state.value.potions[result.potion.id] =
          (state.value.potions[result.potion.id] ?? 0) + 1

        if (!state.value.discoveredRecipeIds.includes(result.recipeId)) {
          state.value.discoveredRecipeIds.push(result.recipeId)
        }

        addExperience(12)
        showNotice('success', `${result.message} +12 досвіду.`)
      } else {
        handleExplosion(result)
      }
    } catch (error) {
      apiError.value = errorMessage(error)
    } finally {
      brewing.value = false
    }
  }

  async function fulfillOrder(order: CustomerOrder): Promise<void> {
    if (selling.value) return

    if ((state.value.potions[order.requestedPotionId] ?? 0) < 1) {
      showNotice('warning', 'У вітрині ще немає потрібного зілля.')
      return
    }

    selling.value = true
    apiError.value = null

    try {
      const sale = await gameApi.sell({
        potionId: order.requestedPotionId,
        requestedPotionId: order.requestedPotionId,
        tradeBonusPercent: state.value.saleBonusPercent,
        tip: order.tip,
      })

      reduceCount(state.value.potions, order.requestedPotionId)
      state.value.gold += sale.goldEarned
      state.value.customerOrders = state.value.customerOrders.filter(
        (queuedOrder) => queuedOrder.id !== order.id,
      )
      addExperience(sale.experienceEarned)
      showNotice(
        'success',
        `Продано! +${sale.goldEarned} золота та +${sale.experienceEarned} досвіду.`,
      )

      try {
        state.value.customerOrders.push(
          ...(await gameApi.getOrders(
            1,
            state.value.customerOrders.map(
              (queuedOrder) => queuedOrder.requestedPotionId,
            ),
          )),
        )
      } catch (error) {
        apiError.value = `Продаж збережено, але нового клієнта не завантажено: ${errorMessage(error)}`
      }
    } catch (error) {
      apiError.value = errorMessage(error)
    } finally {
      selling.value = false
    }
  }

  function usePotion(potion: Potion): void {
    const count = state.value.potions[potion.id] ?? 0
    if (count < 1 || potion.effect.type === 'none') return

    if (
      (potion.effect.type === 'health' &&
        state.value.hp >= state.value.maxHp) ||
      (potion.effect.type === 'mana' &&
        state.value.mp >= state.value.maxMp)
    ) {
      showNotice('info', 'Відповідний показник уже на максимумі.')
      return
    }

    reduceCount(state.value.potions, potion.id)

    if (potion.effect.type === 'health') {
      state.value.hp = Math.min(
        state.value.maxHp,
        state.value.hp + potion.effect.amount,
      )
      showNotice(
        'success',
        `Здоров’я відновлено: ${state.value.hp}/${state.value.maxHp}.`,
      )
    } else {
      state.value.mp = Math.min(
        state.value.maxMp,
        state.value.mp + potion.effect.amount,
      )
      showNotice(
        'success',
        `Ману відновлено: ${state.value.mp}/${state.value.maxMp}.`,
      )
    }
  }

  function chooseReward(choice: RewardChoice): void {
    const reward = pendingReward.value
    if (!reward) return

    if (reward === 'level' && choice === 'health') {
      state.value.maxHp += 15
      state.value.hp = state.value.maxHp
    } else if (reward === 'level' && choice === 'mana') {
      state.value.maxMp += 15
      state.value.mp = state.value.maxMp
    } else if (reward === 'master' && choice === 'trade') {
      state.value.saleBonusPercent += 5
    } else if (reward === 'master' && choice === 'discount') {
      state.value.marketDiscountPercent += 5
    } else {
      return
    }

    state.value.pendingRewards.shift()
  }

  function dismissNotice(): void {
    notice.value = null
  }

  function clearApiError(): void {
    apiError.value = null
  }

  return {
    state,
    catalog,
    potionList,
    loading,
    brewing,
    selling,
    apiError,
    storageError,
    notice,
    pendingReward,
    canBrew,
    experiencePercent,
    initialize,
    buyIngredient,
    selectIngredient,
    returnIngredient,
    brew,
    fulfillOrder,
    usePotion,
    chooseReward,
    dismissNotice,
    clearApiError,
  }
})
