export interface PhotoAlbum {
  id: number;
  name: string;
  description: string;
  cover_photo_id: number | null;
  effective_cover_id: number | null;
  cover_url: string | null;
  created_by: number | null;
  creator_name: string;
  item_count: number;
  video_count: number;
  created_at: string;
  updated_at: string;
  can_manage: boolean;
}

export interface PhotoReaction {
  emoji: string;
  count: number;
  reacted_by_me: boolean;
}

export interface PhotoComment {
  id: number;
  photo_id: number;
  user_id: number | null;
  author_name: string;
  body: string;
  created_at: string;
  can_delete: boolean;
}

export interface PhotoItem {
  id: number;
  album_id: number;
  album_name?: string;
  uploader_id: number | null;
  uploader_name: string;
  media_type: 'image' | 'video';
  mime_type: string;
  original_filename: string;
  size_bytes: number;
  thumb_bytes: number;
  width: number | null;
  height: number | null;
  duration_sec: number | null;
  caption: string;
  taken_at: string | null;
  created_at: string;
  updated_at: string;
  has_thumb: boolean;
  thumb_url: string;
  file_url: string;
  download_url: string;
  is_favorite: boolean;
  favorite_count: number;
  comment_count: number;
  reactions: PhotoReaction[];
  can_edit: boolean;
  can_delete: boolean;
  comments?: PhotoComment[];
}

export interface PhotosAlbumsMeta {
  favorites_count: number;
  favorites_cover_url: string | null;
  total_items: number;
  is_admin: boolean;
  max_file_bytes: number;
  storage: {
    used_bytes: number;
    limit_bytes: number;
    limit_mb: number;
    percent_used: number;
  };
}

interface PhotoStorageMember {
  user_id: number;
  display_name: string;
  role: string;
  family_role: string | null;
  item_count: number;
  photo_count: number;
  video_count: number;
  total_bytes: number;
}

export interface PhotoStorageReport {
  used_bytes: number;
  limit_bytes: number;
  limit_mb: number;
  env_locked: boolean;
  percent_used: number;
  members: PhotoStorageMember[];
  unattributed: {
    item_count: number;
    total_bytes: number;
  };
}
