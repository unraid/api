<script lang="ts" setup>
import { Button } from '@unraid/ui';

interface RemoteProps {
  remote: {
    name: string;
    type: string;
  };
  isDeleting: boolean;
}

defineProps<RemoteProps>();

const emit = defineEmits<{
  'open-crypt-modal': [remote: { name: string; type: string }];
  delete: [name: string];
}>();

const confirmDelete = (name: string) => {
  if (confirm(`Are you sure you want to delete "${name}"?`)) {
    emit('delete', name);
  }
};
</script>

<template>
  <div class="rounded-lg border border-gray-200 bg-white p-4 shadow-xs">
    <div class="flex items-start justify-between">
      <div class="space-y-1">
        <h3 class="text-lg font-medium">{{ remote.name }}</h3>
        <p class="text-sm text-gray-600">Type: {{ remote.type }}</p>
      </div>
      <div class="flex gap-2">
        <Button
          v-if="remote.type !== 'crypt'"
          size="sm"
          variant="secondary"
          @click="emit('open-crypt-modal', remote)"
        >
          Add Crypt
        </Button>
        <Button
          size="sm"
          variant="destructive"
          :loading="isDeleting"
          @click="confirmDelete(remote.name)"
        >
          Delete
        </Button>
      </div>
    </div>
  </div>
</template>
