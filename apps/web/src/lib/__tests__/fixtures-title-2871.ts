/** Stored names and custom fields of published products (Production, 2026-12-05). */
export interface TitleFixtureRow {
  readonly category: 'cameras' | 'cosmetics' | 'mother-baby' | 'supplements';
  readonly name: string;
  readonly brand: string;
  readonly custom?: Record<string, unknown>;
}

export const TITLE_2871_FIXTURE: readonly TitleFixtureRow[] = [
  {
    category: 'cameras',
    name: 'DJI Osmo Pocket 4P Vlog Combo Đen',
    brand: 'DJI',
    custom: { camera_type: 'Vlog Camera', video_resolution: '4K' },
  },
  {
    category: 'cameras',
    name: 'DJI Osmo Pocket 4P Standard Combo Đen',
    brand: 'DJI',
    custom: { camera_type: 'Vlog Camera' },
  },
  {
    category: 'cameras',
    name: 'DJI 4K chống rung Osmo Pocket 4P Standard',
    brand: 'DJI',
    custom: { camera_type: 'Vlog Camera' },
  },
  {
    category: 'cameras',
    name: 'GoPro Camera hành trình Hero 13 Black',
    brand: 'GoPro',
    custom: { camera_type: 'Action Cam' },
  },
  {
    category: 'cameras',
    name: 'Sony ZV-1',
    brand: 'Sony',
    custom: { camera_type: 'Vlog Camera' },
  },
  {
    category: 'cosmetics',
    name: 'Acnes Giấy thấm dầu kiểm soát nhờn ngừa mụn Oil Remover',
    brand: 'Acnes',
  },
  {
    category: 'cosmetics',
    name: 'Acnes Kem chống nắng cho da dầu mụn Blemish Control Sunscreen 50g',
    brand: 'Acnes',
    custom: {
      skin_type: 'da dau mun',
      volume_ml_g: '50g',
      product_form: 'sunscreen',
    },
  },
  {
    category: 'cosmetics',
    name: 'Acnes Miếng dán mụn giúp giảm mụn sưng viêm Clear Patch 24 Miếng',
    brand: 'Acnes',
  },
  {
    category: 'cosmetics',
    name: 'Acnes Sữa rửa mặt ngăn ngừa mụn Creamy Wash 100g',
    brand: 'Acnes',
    custom: { volume_ml_g: '100g', product_form: 'cleanser' },
  },
  {
    category: 'cosmetics',
    name: 'An Tâm Thùng/Combo Khẩu Trang Y Tế Kháng Khuẩn Chống Nắng 6A 10 Túi',
    brand: 'An Tâm',
    custom: { product_form: 'sunscreen' },
  },
  {
    category: 'cosmetics',
    name: 'Durex Bao cao su Jeans Hộp 30 bao',
    brand: 'Durex',
  },
  {
    category: 'cosmetics',
    name: 'Hada Labo Kem dưỡng trắng Perfect White Tranexamic Acid Cream 50g',
    brand: 'Hada Labo',
    custom: { volume_ml_g: '50g', product_form: 'cream' },
  },
  {
    category: 'cosmetics',
    name: 'Head & Shoulders Dầu Gội Chai 625ml',
    brand: 'Head & Shoulders',
    custom: { volume_ml_g: '625ml', product_form: 'wash' },
  },
  {
    category: 'cosmetics',
    name: 'Nivea Kem Dưỡng Ẩm Da Crème 30 ml',
    brand: 'Nivea',
  },
  {
    category: 'cosmetics',
    name: 'Nivea Sữa Dưỡng Thể Dưỡng Ẩm Chuyên Sâu 48H | Thấm 500 ml',
    brand: 'Nivea',
  },
  {
    category: 'cosmetics',
    name: 'Pantene Dầu Gội Ngăn Rụng Tóc',
    brand: 'Pantene',
    custom: { volume_ml_g: '650ml', product_form: 'wash' },
  },
  {
    category: 'cosmetics',
    name: 'Selsun Dầu gội chống gàu sạch gàu & hết ngứa da 100ml',
    brand: 'Selsun',
    custom: { volume_ml_g: '100ml', product_form: 'wash' },
  },
  {
    category: 'mother-baby',
    name: 'A2 Sữa Platinum Premium Infant Formula số 3 900g',
    brand: 'A2',
    custom: {
      product_type: 'formula_milk',
      formula_stage: '3',
      weight_or_size: '900g',
    },
  },
  { category: 'mother-baby', name: 'Anlene Bao bì mới', brand: 'Anlene' },
  {
    category: 'mother-baby',
    name: 'Anlene Sữa Bột Hương Vanilla Hộp Giấy 1,2kg',
    brand: 'Anlene',
  },
  {
    category: 'mother-baby',
    name: 'Enfamil Thực phẩm bổ sung Enfagrow A+ Superior 180mlx3',
    brand: 'Enfamil',
  },
  {
    category: 'mother-baby',
    name: 'Huggies Tã/bỉm dán sơ sinh Skin Perfect NB 70+4 miếng với',
    brand: 'Huggies',
    custom: { diaper_count: 74, product_type: 'diaper', weight_or_size: 'NB' },
  },
  {
    category: 'mother-baby',
    name: 'Nestlé NAN Sữa bột OPTIPRO PLUS 1 800g/lon với 5HMO Sản Xuất',
    brand: 'Nestlé NAN',
    custom: {
      product_type: 'formula_milk',
      formula_stage: '1',
      weight_or_size: '800g',
    },
  },
  {
    category: 'mother-baby',
    name: 'Similac Combo 2 sữa bột Total Protection 0+',
    brand: 'Similac',
    custom: {
      product_type: 'formula_milk',
      formula_stage: '0+',
      weight_or_size: '800g-combo2',
    },
  },
  {
    category: 'mother-baby',
    name: 'Similac Combo 6 hộp sữa bột Total Protection 2+',
    brand: 'Similac',
  },
  {
    category: 'mother-baby',
    name: 'Värna Sữa Bột Diabetes lon 850g',
    brand: 'Värna',
    custom: { product_type: 'formula_milk', weight_or_size: '850g' },
  },
  {
    category: 'supplements',
    name: 'Ampharco USA Viên uống tăng cường sức khỏe Amfagold Cordy Plus Hộp 30 viên',
    brand: 'Ampharco USA',
  },
  {
    category: 'supplements',
    name: 'Arkopharma TPBVSK Azinc Vitalite Bổ Sung Vitamin và Khoáng Chất Giúp 120 viên',
    brand: 'Arkopharma',
    custom: { serving_size: 'Hộp 120 viên' },
  },
  {
    category: 'supplements',
    name: 'Berocca Viên sủi Bayer bổ sung vitamin và khoáng chất 10',
    brand: 'Berocca',
    custom: { dosage_form: 'effervescent', serving_size: '10 viên' },
  },
  {
    category: 'supplements',
    name: 'Blackmores Tinh dầu hoa anh thảo Evening Primrose Oil hỗ trợ 190 viên',
    brand: 'Blackmores',
    custom: { serving_size: 'Chai 190 viên' },
  },
  {
    category: 'supplements',
    name: 'Blackmores Vitamin tổng hợp dành cho nam multivitamin for men 50',
    brand: 'Blackmores',
  },
  {
    category: 'supplements',
    name: 'Damode DMAXX thức uống bổ sung vitamin năng lượng không đường 3 gói',
    brand: 'Damode',
  },
  {
    category: 'supplements',
    name: 'Fitobimbi Junior Omega Hộp 30ml Bổ Sung Giúp Phát Triển Trí',
    brand: 'Fitobimbi',
  },
  {
    category: 'supplements',
    name: 'Kingphar Viên uống vitamin 3B plus new hộp 100v',
    brand: 'Kingphar',
    custom: { dosage_form: 'tablet' },
  },
  {
    category: 'supplements',
    name: 'Kudos Combo 2 TPBVSK Viên Sủi VITAMIN C 1000MG + Viên 20 viên',
    brand: 'Kudos',
    custom: { dosage_form: 'effervescent', serving_size: '20 viên' },
  },
  {
    category: 'supplements',
    name: 'Livespo Thực phẩm bảo vệ sức khỏe ® KIDS 20 ống/hộp',
    brand: 'Livespo',
    custom: { serving_size: '20 ống' },
  },
  {
    category: 'supplements',
    name: 'OstroVit Multivitamin 100% VITAMIN Forte 90/120 viên',
    brand: 'OstroVit',
  },
  {
    category: 'supplements',
    name: 'Sanofi Corbiere Calcium Plus 10 ML hỗ trợ tăng cường hấp 30 ống',
    brand: 'Sanofi',
    custom: { serving_size: '10 ML' },
  },
  {
    category: 'supplements',
    name: 'SKD Pharma Sủi Vitamin D3k2 SKD Pharmar DÀNH CHO BÉ 4 TUỔI 20 VIÊN',
    brand: 'SKD Pharma',
    custom: { serving_size: 'HỘP 20 VIÊN' },
  },
  {
    category: 'supplements',
    name: 'Welson Nước Uống Hồng Sâm Đông Trùng Hạ Thảo Hàn Quốc',
    brand: 'Welson',
    custom: { dosage_form: 'liquid', serving_size: 'Hộp 10 chai' },
  },
];
